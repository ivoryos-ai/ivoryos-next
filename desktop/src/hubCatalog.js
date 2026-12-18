'use strict';
// The Automation Hub's catalog, read straight from the Hub's database (Supabase's REST API).
//
// The launcher used to ask the Hub website for it (`/api/catalog/*`), which meant the catalog only
// worked where that website was deployed with those routes. The database is reachable directly
// with its public key, and row-level security decides what each request may see: anonymous gets
// public rows, a signed-in request (the person's session, from account.js) also gets their own
// private rows and their organizations' -- the private hub. So nothing here filters visibility.
//
// The one exception is a Hub whose database predates the private hub (no `visibility` column;
// supabase_migrations/20260929_private_hub_and_plugin_api.sql in landing-page-supabase). Its read
// policies are `using (true)`, so it returns everyone's unlisted rows; for that database this
// applies the rule the Hub website applies in each page -- listed rows, plus the caller's own.
//
// The conversions (a driver to a deck entry, a plugin to a deck reference, a template to an edge
// workflow) mirror the Hub's utils/deck-manifest.ts and utils/workflow-format.ts, which its own
// "Open in IvoryOS" button uses. Change them together: two decks built from one module must match.
//
// Pure apart from the injected `fetch`, so it is tested without Electron (test/hubCatalog.test.js).

const DECK_FORMAT = 'ivoryos-deck/1';
const DEVICE_FIELDS = 'devices(name,vendor,category,image_url)';
const OWNER_FIELDS = 'visibility,org_id,contributor_id,organizations(name)';

const MODULE_FIELDS = `id,name,description,icon_emoji,pip_name,module_path,module_name,connection,os,init_args,python_command,is_tested_with_ivoryos,updated_at,${DEVICE_FIELDS}`;
const SUMMARY_FIELDS = `id,name,description,icon_emoji,pip_name,connection,is_tested_with_ivoryos,updated_at,${DEVICE_FIELDS}`;
const PLATFORM_FIELDS = 'id,name,description,image_url,demo_url,modules,updated_at';
const PLUGIN_FIELDS = 'id,name,description,pip_name,import_path,module_name,is_agnostic,module_ids,platform_ids,screenshot_urls,updated_at';
const TEMPLATE_FIELDS = 'id,title,description,module_ids,platform_id,updated_at,workflow_json';

class HubError extends Error {}

// Chromium's names (Electron's net.fetch fails with "net::ERR_INTERNET_DISCONNECTED") and Node's
// (fetch's `cause.code`) for a computer that is not on the internet: no network, or no name
// server answering, which is how a Wi-Fi without an uplink looks.
const OFFLINE = /ERR_INTERNET_DISCONNECTED|ERR_NAME_NOT_RESOLVED|ERR_NAME_RESOLUTION_FAILED|ERR_NETWORK_CHANGED|ERR_ADDRESS_UNREACHABLE|ENOTFOUND|EAI_AGAIN|ENETUNREACH|ENETDOWN/;

/**
 * A request that never got an answer, said so a person knows what to do: offline (the commonest
 * case, a laptop off Wi-Fi) is told to connect, with `code: 'offline'` so a page can say it its
 * own way; anything else on the way (a timeout, a firewall or proxy, a certificate) is told what
 * to check, with the cause kept for whoever has to look into it.
 */
function unreachable(e, name, online) {
    const cause = [e && e.message, e && e.cause && e.cause.code, e && e.code].filter(Boolean).join(' ');
    if (online() === false || OFFLINE.test(cause)) {
        return Object.assign(new HubError(`No internet connection. Connect to the internet to reach ${name}.`), { code: 'offline' });
    }
    return Object.assign(
        new HubError(`Could not reach ${name} (${e && e.message}). Check the internet connection, or a firewall or proxy in the way, and try again.`),
        { code: 'unreachable' },
    );
}

// --- conversions (mirror landing-page-supabase utils/deck-manifest.ts) ----------------------------

/** A pip requirement for a Hub package field: a bare repository URL gets the `git+` it needs. */
function requirementFor(pkg) {
    const target = String(pkg || '').trim();
    if (!target) return '';
    if (/^(git|hg|bzr|svn)\+/i.test(target)) return target;
    if (/\.(whl|tar\.gz|tgz|zip)(#.*)?$/i.test(target)) return target;
    if (/^(https?|ssh):\/\//i.test(target) || target.startsWith('git@')) return `git+${target}`;
    return target;
}

const PACKAGE_NAME = /^[A-Za-z0-9](?:[A-Za-z0-9._-]*[A-Za-z0-9])?(?:\[[A-Za-z0-9._-]+(?:\s*,\s*[A-Za-z0-9._-]+)*\])?$/;
const VERSION_SPEC = /^(?:(?:===|==|!=|~=|<=|>=|<|>)\s*[A-Za-z0-9.*+!_-]+(?:\s*,\s*(?:===|==|!=|~=|<=|>=|<|>)\s*[A-Za-z0-9.*+!_-]+)*)?$/;

/**
 * What a module's current version pins beside its own package (`module_versions.requires`,
 * {"pylabrobot": "==1.0.0b1"}), as requirements installed in the same resolution. A pre-release
 * pinned there has to be named in the install: uv takes one only for a package the install names
 * itself, so `plr-ivoryos==1.0.0b1` alone was refused for the `pylabrobot==1.0.0b1` it depends on.
 * An entry that is not a package name with a version spec is left out, with a warning.
 */
function pinnedRequirements(requires) {
    const requirements = [];
    const warnings = [];
    if (!requires || typeof requires !== 'object' || Array.isArray(requires)) return { requirements, warnings };
    for (const [pkg, spec] of Object.entries(requires)) {
        const name = String(pkg).trim();
        const version = spec === null || spec === undefined ? '' : String(spec).trim();
        if (PACKAGE_NAME.test(name) && VERSION_SPEC.test(version)) requirements.push(`${name}${version}`);
        else warnings.push(`Not installed, not a package and a version: ${`${name} ${version}`.trim()}`);
    }
    return { requirements, warnings };
}

/** One form value as the deck argument it stands for; undefined means "leave it out". */
function argValue(def, value) {
    if (def.type === 'object') {
        const inner = value && typeof value === 'object' ? value : {};
        const args = {};
        for (const nested of def.args || []) {
            const v = argValue(nested, inner[nested.name]);
            if (v !== undefined) args[nested.name] = v;
        }
        if (!def.import_path || !def.class_name) return args;
        return { $object: { import: def.import_path, class: def.class_name, args } };
    }
    if (value === undefined || value === null || value === '') return undefined;
    switch (def.type) {
        case 'int': { const n = Number.parseInt(String(value), 10); return Number.isFinite(n) ? n : String(value); }
        case 'float': { const n = Number.parseFloat(String(value)); return Number.isFinite(n) ? n : String(value); }
        case 'bool': return value === true || value === 'true' || value === 'True';
        default: return String(value);
    }
}

/** `python_command` (`connect()`, `device.Connect(address="...")`) as deck `calls`. */
function parsePythonCommand(command) {
    const text = String(command || '').trim();
    if (!text) return { calls: [] };
    const match = /^(?:device)?\.?([A-Za-z_]\w*)\(([\s\S]*)\)$/.exec(text);
    if (!match) return { calls: [], warning: `Setup command not converted, run it yourself: ${text}` };
    const [, method, argText] = match;
    const args = {};
    const body = argText.trim();
    if (body) {
        const argRe = /\s*([A-Za-z_]\w*)\s*=\s*("(?:[^"\\]|\\.)*"|'(?:[^'\\]|\\.)*'|-?\d+(?:\.\d+)?|True|False|None)\s*(?:,|$)/y;
        let consumed = 0;
        let m;
        while ((m = argRe.exec(body)) !== null) {
            const raw = m[2];
            args[m[1]] = raw === 'True' ? true : raw === 'False' ? false : raw === 'None' ? null
                : /^["']/.test(raw) ? raw.slice(1, -1) : Number(raw);
            consumed = argRe.lastIndex;
        }
        if (consumed !== body.length) return { calls: [], warning: `Setup command not converted, run it yourself: ${text}` };
    }
    return { calls: [{ method, ...(Object.keys(args).length ? { args } : {}) }] };
}

/**
 * One Hub module plus the person's settings, as a deck instrument and its packages: the module's
 * own, then what its current version pins beside it (`module.requires`, see pinnedRequirements).
 */
function moduleToDeckEntry(module, name, connection = {}) {
    const warnings = [];
    const args = {};
    if (connection.type === 'usb') {
        if (connection.port) args.port = String(connection.port);
    } else if (connection.type) {
        if (connection.ip) args.ip = String(connection.ip);
        if (connection.networkPort !== undefined && connection.networkPort !== '') {
            const n = Number(connection.networkPort);
            args.port = Number.isFinite(n) ? n : String(connection.networkPort);
        }
    }
    for (const def of module.init_args || []) {
        const v = argValue(def, connection.args && connection.args[def.name]);
        if (v !== undefined) args[def.name] = v;
    }
    const { calls, warning } = parsePythonCommand(module.python_command);
    if (warning) warnings.push(warning);
    const requirement = requirementFor(module.pip_name);
    const pinned = pinnedRequirements(module.requires);
    warnings.push(...pinned.warnings);
    return {
        instrument: {
            name,
            import: module.module_path || module.pip_name || '',
            class: module.module_name,
            ...(Object.keys(args).length ? { args } : {}),
            ...(calls && calls.length ? { calls } : {}),
            hub: { moduleId: module.id, name: module.name, init_args: module.init_args || [], connection: module.connection || [] },
        },
        packages: [...(requirement ? [requirement] : []), ...pinned.requirements],
        warnings,
    };
}

/**
 * A plugin's deck entry, or why it has none. Only v2 (an ivoryos_edge Plugin) can be on a deck; a
 * v1 plugin is a Flask blueprint this IvoryOS cannot run. A database without `plugin_api` predates
 * v2 on the Hub, so everything in it is v1.
 */
function pluginToDeckEntry(plugin) {
    const name = String(plugin.name || '').trim();
    if ((plugin.plugin_api || 'v1') !== 'v2') {
        return {
            packages: [], plugins: [],
            blocked: `${name} is a v1 plugin, a Flask blueprint for the original IvoryOS. This IvoryOS runs only v2 plugins. `
                + 'Its author can port it; the IvoryOS plugin guide covers moving a Flask blueprint plugin over.',
        };
    }
    const importPath = String(plugin.import_path || '').trim();
    const attribute = String(plugin.module_name || 'plugin').trim();
    if (!/^[A-Za-z_][\w.]*$/.test(importPath) || !/^[A-Za-z_]\w*$/.test(attribute)) {
        return { packages: [], plugins: [], blocked: `${name} does not say which module and attribute hold its plugin.` };
    }
    const requirement = requirementFor(plugin.pip_name);
    return { packages: requirement ? [requirement] : [], plugins: [`${importPath}:${attribute}`], blocked: null };
}

// --- templates (mirror landing-page-supabase utils/workflow-format.ts) ----------------------------

const FLOW_CONTROL = 'Flow_Control';
const isFlowControl = (instrument) => instrument === 'Flow Control' || instrument === FLOW_CONTROL;

function uuidOf(b) {
    return Number.isFinite(Number(b && b.uuid)) ? Number(b.uuid) : Math.floor(Math.random() * 1e9);
}

const SET_VARIABLE_TYPES = ['auto', 'str', 'int', 'float', 'bool'];

/** A value that is one `#name` and nothing else (shared-ui flowControl.ts `wholeReference`). */
const isWholeReference = (value) => /^\s*#\s*[A-Za-z_]\w*\s*$/.test(value);

/** The name of a value that is one `#name` and nothing else, or null. */
const wholeReference = (value) => {
    const m = typeof value === 'string' ? /^\s*#\s*([A-Za-z_]\w*)\s*$/.exec(value) : null;
    return m ? m[1] : null;
};

/**
 * `#x + 5` -> `x + 5`, quoted text left alone except inside an f-string's braces, with the names
 * whose `#` was taken away (shared-ui flowControl.ts `referenceMarks`).
 */
function referenceMarks(expression) {
    const names = [];
    if (isWholeReference(expression)) return { text: expression, names };
    let out = '';
    let quote = null;
    let fString = false;
    let depth = 0;
    for (let i = 0; i < expression.length; i++) {
        const ch = expression[i];
        if (quote && depth === 0) {
            out += ch;
            if (ch === '\\' && i + 1 < expression.length) out += expression[++i];
            else if (fString && ch === '{') {
                if (expression[i + 1] === '{') out += expression[++i];
                else depth = 1;
            } else if (ch === quote) { quote = null; fString = false; }
            continue;
        }
        if (quote) {
            if (ch === '{') depth += 1;
            else if (ch === '}') depth -= 1;
        } else if (ch === '"' || ch === "'") {
            quote = ch;
            const prefix = /(?:^|[^\w])([rRbBuUfF]{1,2})$/.exec(out);
            fString = !!prefix && /f/i.test(prefix[1]);
            out += ch;
            continue;
        }
        if (ch === '#') {
            const name = /^\s*([A-Za-z_]\w*)/.exec(expression.slice(i + 1));
            if (name) {
                if (!names.includes(name[1])) names.push(name[1]);
                continue;
            }
        }
        out += ch;
    }
    return { text: out, names };
}

const withoutReferenceMarks = (expression) => referenceMarks(expression).text;

const pythonText = (value) => (typeof value === 'boolean' ? (value ? 'True' : 'False') : value == null ? 'None' : String(value));

const INPUT_TYPES = ['str', 'int', 'float', 'bool'];

const LEGACY_BLOCKS = {
    if: { if: 'If', else: 'Else', endif: 'End_If' },
    while: { while: 'While', endwhile: 'End_While' },
};

/** An old If or While condition as Python (shared-ui flowControl.ts `legacyCondition`). */
function legacyCondition(statement, method) {
    const written = statement == null ? '' : pythonText(statement).trim();
    if (!written) return { text: method === 'If' ? 'True' : 'False', names: [] };
    const lone = wholeReference(written);
    if (lone) return { text: lone, names: [lone] };
    const marks = referenceMarks(written);
    return { text: marks.text.trim(), names: marks.names };
}

/**
 * The original IvoryOS's built-in pseudo-instruments (`wait`, `pause`, `input`, `comment`,
 * `variable`, `math_variable`, `if`/`else`/`endif`, `while`/`endwhile`), as Core's Flow Control
 * steps. The same conversion as `fromLegacyBuiltIn` in shared-ui's flowControl.ts (the Designer's
 * JSON import), which this app cannot import; both are checked against
 * tests/fixtures/legacy_steps.json. The Hub converts none of these itself.
 */
function builtInStep(b) {
    const instrument = String((b && b.instrument) || '');
    const action = String((b && b.action) ?? '');
    const statement = b && b.args ? b.args.statement : undefined;
    const block = LEGACY_BLOCKS[instrument] && LEGACY_BLOCKS[instrument][action];
    if (block === 'If' || block === 'While') {
        return { instrument: FLOW_CONTROL, action: block, args: { condition: legacyCondition(statement, block).text }, arg_types: { condition: 'str' } };
    }
    if (block) return { instrument: FLOW_CONTROL, action: block, args: {}, arg_types: {} };
    if (instrument === 'comment' && action === 'comment') {
        return { instrument: FLOW_CONTROL, action: 'Comment', args: { message: statement == null ? '' : String(statement) }, arg_types: { message: 'str' } };
    }
    if (instrument === 'input') {
        const name = action.trim();
        const declared = String((b.arg_types && b.arg_types.statement) || 'str');
        const prompt = statement == null ? '' : String(statement);
        return name
            ? { instrument: FLOW_CONTROL, action: 'User_Input', args: { prompt, variable_name: name, input_type: INPUT_TYPES.includes(declared) ? declared : 'str' }, arg_types: { prompt: 'str', variable_name: 'str', input_type: 'str' } }
            : { instrument: FLOW_CONTROL, action: 'User_Input', args: { prompt }, arg_types: { prompt: 'str' } };
    }
    if (instrument === 'wait') {
        const seconds = Number(statement);
        return { instrument: FLOW_CONTROL, action: 'Sleep', args: { duration_seconds: Number.isFinite(seconds) ? seconds : statement }, arg_types: { duration_seconds: 'float' } };
    }
    if (instrument === 'pause') {
        // A User input with no name to save under only pauses: the message, then Continue.
        return {
            instrument: FLOW_CONTROL, action: 'User_Input',
            args: { prompt: String(statement ?? 'Continue?') },
            arg_types: { prompt: 'str' },
        };
    }
    if (instrument !== 'variable' && instrument !== 'math_variable') return null;
    // One Set variable. The old runner evaluated a quoted or f-string `str` statement and every
    // math one, never converting a `str` math result: those become `auto` expressions.
    const isMath = instrument === 'math_variable';
    const declared = String((b.arg_types && b.arg_types.statement) || (isMath ? 'float' : 'str'));
    let type = SET_VARIABLE_TYPES.includes(declared) ? declared : 'auto';
    let value = pythonText(statement);
    if (!isWholeReference(value)) {
        if (type === 'str' && (isMath || /^\s*[fF]?["']/.test(value))) type = 'auto';
        if (type !== 'str') value = withoutReferenceMarks(value).trim();
    }
    return {
        instrument: FLOW_CONTROL, action: 'Set_Variable',
        args: { variable_name: String(b.action || ''), value, type },
        arg_types: { variable_name: 'str', value: 'str', type: 'str' },
    };
}

/** The names an old step reads by name once converted, written with `#` (shared-ui `legacyNamesRead`). */
function legacyNamesRead(b) {
    const instrument = String((b && b.instrument) || '');
    const block = LEGACY_BLOCKS[instrument] && LEGACY_BLOCKS[instrument][String((b && b.action) ?? '')];
    if (block === 'If' || block === 'While') return legacyCondition(b.args && b.args.statement, block).names;
    if (instrument !== 'variable' && instrument !== 'math_variable') return [];
    const step = builtInStep(b);
    if (!step || isWholeReference(step.args.value) || step.args.type === 'str') return [];
    return referenceMarks(pythonText(b.args && b.args.statement)).names;
}

const LIBRARY = 'Library Workflows';

/** The names old steps save, in order, a reused workflow's included (Classic's `saved_names`). */
function legacySavedNames(steps) {
    const names = [];
    for (const step of Array.isArray(steps) ? steps : []) {
        if (!step || typeof step !== 'object' || step.disabled === true) continue;
        const found = Array.isArray(step.workflow)
            ? legacyOutputs(step).map(([, outside]) => outside)
            : (Array.isArray(step.return) ? step.return : [step.return]).map((n) => String(n ?? '').trim());
        for (const name of found) if (name && !names.includes(name)) names.push(name);
    }
    return names;
}

/** `[name inside, name it is saved under]` for each value a reused workflow's step hands back. */
function legacyOutputs(step) {
    const inside = legacySavedNames(step.workflow);
    const saved = step.return;
    if (Array.isArray(saved) && saved.length === inside.length) {
        return inside.map((name, i) => [name, String(saved[i] ?? '').trim() || name]);
    }
    if (typeof saved === 'string' && saved.trim() && inside.length === 1) return [[inside[0], saved.trim()]];
    return inside.map((name) => [name, name]);
}

function repeatCount(statement) {
    const ref = wholeReference(statement);
    if (ref) return { text: ref, names: [ref] };
    if (statement == null || String(statement).trim() === '') return { text: '1', names: [] };
    const n = Number(statement);
    return Number.isFinite(n) ? { text: String(Math.trunc(n)), names: [] } : { text: String(statement).trim(), names: [] };
}

/**
 * Old steps as the edge saves them: one by one through `builtInStep`, and with the steps around
 * them where one becomes several or a link (shared-ui legacyWorkflow.ts `fromLegacyWorkflow`, held
 * to the same fixture): a repeat loop is a While loop with a counter of its own, a `#name` an
 * expression reads by name that nothing earlier saved is read first by a Set variable step, a
 * reused workflow's step is a link to the saved workflow of its name, a list `return` is pointers
 * by position, and a disabled step stays, disabled, reading and saving nothing. `saved` is what earlier steps saved, `taken` every
 * name the workflow uses.
 */
function convertLegacy(blocks, saved, taken) {
    const out = [];
    const loops = [];
    const flow = (action, args, batch) => ({
        instrument: FLOW_CONTROL, action, args,
        arg_types: Object.fromEntries(Object.keys(args).map((key) => [key, 'str'])),
        return: '', batch_action: batch,
    });
    const setVariable = (name, value, type, batch) => flow('Set_Variable', { variable_name: name, value, type }, batch);
    const readFirst = (names, batch) => {
        for (const name of names) {
            if (saved.has(name)) continue;
            out.push(setVariable(name, `#${name}`, 'auto', batch));
            saved.add(name);
        }
    };
    const fresh = (base) => {
        let name = base;
        for (let n = 2; taken.has(name); n++) name = `${base}_${n}`;
        taken.add(name);
        return name;
    };

    for (const b of Array.isArray(blocks) ? blocks : []) {
        if (!b || typeof b !== 'object') continue;
        const off = b.disabled === true;
        const kept = (converted) => (off ? { ...converted, disabled: true } : converted);
        const instrument = String(b.instrument || '');
        const action = String(b.action ?? b.method ?? '');
        const batch = !!(b.batch_action ?? b.isBatchAction);
        if (instrument === 'repeat' && action === 'repeat') {
            const count = repeatCount(b.args && b.args.statement);
            if (!off) readFirst(count.names, batch);
            const counter = fresh('repeat_i');
            out.push(kept(setVariable(counter, '0', 'int', batch)), kept(flow('While', { condition: `${counter} < ${count.text}` }, batch)));
            saved.add(counter);
            loops.push({ counter, batch });
            continue;
        }
        if (instrument === 'repeat' && action === 'endrepeat') {
            const loop = loops.pop();
            if (loop) out.push(setVariable(loop.counter, `${loop.counter} + 1`, 'int', loop.batch), flow('End_While', {}, loop.batch));
            continue;
        }
        if (instrument === 'workflows' && Array.isArray(b.workflow)) {
            const outputs = legacyOutputs(b);
            const renamed = outputs.filter(([inside, outside]) => inside !== outside).map(([path, v]) => ({ path, var: v }));
            if (!off) outputs.forEach(([, outside]) => saved.add(outside));
            out.push(kept({
                instrument: LIBRARY, action, args: { ...(b.args || {}) }, arg_types: {},
                return: '', ...(renamed.length ? { return_bindings: renamed } : {}),
                ref: { name: action, mode: 'latest' }, batch_action: batch,
            }));
            continue;
        }
        const builtIn = builtInStep(b);
        if (builtIn) {
            // An Else or an End is not switched off by itself.
            const skipped = off && !['Else', 'End_If', 'End_While'].includes(builtIn.action);
            if (!skipped) readFirst(legacyNamesRead(b), batch);
            out.push({ ...builtIn, return: '', batch_action: batch, ...(skipped ? { disabled: true } : {}) });
            if (!skipped && builtIn.args.variable_name) saved.add(String(builtIn.args.variable_name));
            continue;
        }
        let converted = b;
        if (Array.isArray(b.return)) {
            const bindings = b.return.map((name, i) => ({ path: String(i), var: String(name ?? '').trim() })).filter((x) => x.var);
            converted = { ...b, return: bindings.map((x) => x.var).join(', '), ...(bindings.length && !b.return_bindings ? { return_bindings: bindings } : {}) };
        }
        const bindings = converted.return_bindings || converted.returnBindings;
        const names = Array.isArray(bindings) && bindings.length
            ? bindings.map((x) => String((x && x.var) || '').trim())
            : String(converted.return ?? converted.returnVar ?? '').split(',').map((n) => n.trim());
        if (!off) names.filter(Boolean).forEach((name) => saved.add(name));
        out.push(converted);
    }
    for (const loop of loops.reverse()) {
        out.push(setVariable(loop.counter, `${loop.counter} + 1`, 'int', loop.batch), flow('End_While', {}, loop.batch));
    }
    return out;
}

/** Converted steps in the shape the edge saves, numbered. */
function toEdgeBlocks(blocks) {
    return blocks.map((b, i) => {
        const instrument = String((b && b.instrument) || '');
        return {
            id: i + 1,
            uuid: uuidOf(b),
            instrument: isFlowControl(instrument) ? FLOW_CONTROL : instrument.startsWith('deck.') ? instrument.slice(5) : instrument,
            action: String((b && (b.action ?? b.method)) ?? ''),
            args: b && b.args && typeof b.args === 'object' ? b.args : (b && b.params && typeof b.params === 'object' ? b.params : {}),
            arg_types: b && b.arg_types && typeof b.arg_types === 'object' ? b.arg_types : {},
            return: String((b && (b.return ?? b.returnVar)) ?? ''),
            ...(b && (b.return_bindings || b.returnBindings) ? { return_bindings: b.return_bindings || b.returnBindings } : {}),
            ...(b && b.ref ? { ref: b.ref } : {}),
            batch_action: !!(b && (b.batch_action ?? b.isBatchAction)),
            // Saved as the edge saves it (workflows.py active_blocks): kept, and never run.
            ...(b && b.disabled === true ? { disabled: true } : {}),
        };
    });
}

/**
 * A template's stored workflow (legacy `script_dict`, or the edge's own shape) as the edge saves it.
 * A workflow it reuses is a link by name; the copy the template carries is not added to the deck.
 */
function toEdgeWorkflow(json, fallbackName) {
    const phases = (json && (json.script_dict || json)) || {};
    const saved = new Set();
    const taken = new Set(JSON.stringify(json ?? null).match(/[A-Za-z_]\w*/g) || []);
    return {
        name: String((json && json.name) || fallbackName || 'Hub template'),
        description: String((json && json.description) || ''),
        prep: toEdgeBlocks(convertLegacy(phases.prep, saved, taken)),
        script: toEdgeBlocks(convertLegacy(phases.script ?? phases.sequence, saved, taken)),
        cleanup: toEdgeBlocks(convertLegacy(phases.cleanup, saved, taken)),
    };
}

/** One list of old steps, converted (the fixture's `sequences`, shared-ui `fromLegacySteps`). */
function fromLegacySteps(blocks) {
    return convertLegacy(blocks, new Set(), new Set(JSON.stringify(blocks ?? null).match(/[A-Za-z_]\w*/g) || []));
}

function instrumentsUsed(workflow) {
    const seen = [];
    for (const block of [...workflow.prep, ...workflow.script, ...workflow.cleanup]) {
        if (block.instrument && !isFlowControl(block.instrument) && block.instrument !== LIBRARY && !seen.includes(block.instrument)) seen.push(block.instrument);
    }
    return seen;
}

const ids = (values) => (Array.isArray(values) ? values.map(Number).filter(Number.isFinite) : []);

function templateSummary(t) {
    const { workflow_json: body, ...rest } = t;
    const workflow = toEdgeWorkflow(body, t.title || `template_${t.id}`);
    return {
        ...rest,
        module_ids: ids(t.module_ids),
        workflowName: workflow.name,
        instruments: instrumentsUsed(workflow),
        steps: { prep: workflow.prep.length, script: workflow.script.length, cleanup: workflow.cleanup.length },
    };
}

// --- the database -------------------------------------------------------------------------------

class HubCatalog {
    /**
     * @param {object} opts
     * @param {typeof fetch} opts.fetch
     * @param {string} opts.url     the Hub's Supabase project URL
     * @param {string} opts.key     its public (anon) key
     * @param {() => Promise<string|null>} opts.token   the signed-in session's access token, or null
     * @param {() => string|null} opts.userId           the signed-in user's id, or null
     * @param {() => boolean|null} [opts.online]        whether this computer is on a network (Electron's
     *                                                  net.isOnline), or null when it cannot tell
     */
    constructor({ fetch, url, key, token = async () => null, userId = () => null, online = () => null }) {
        this.fetch = fetch;
        this.online = online;
        this.url = url.replace(/\/+$/, '');
        this.key = key;
        this.token = token;
        this.userId = userId;
        this.legacy = null; // true: the database has no `visibility` yet (learned on first read)
    }

    async _get(table, query) {
        const token = await this.token().catch(() => null);
        let res;
        try {
            res = await this.fetch(`${this.url}/rest/v1/${table}?${query}`, {
                headers: { apikey: this.key, Authorization: `Bearer ${token || this.key}`, Accept: 'application/json' },
            });
        } catch (e) {
            throw unreachable(e, 'the Automation Hub', this.online);
        }
        const text = await res.text();
        let body = null;
        try { body = text ? JSON.parse(text) : null; } catch { /* not JSON */ }
        // The service in front of the database is down or overloaded (a gateway's answer, not the
        // database's): nothing the person did, and nothing to read in its page of HTML.
        if ([502, 503, 504].includes(res.status)) {
            throw Object.assign(new HubError(`The Automation Hub is not answering right now (${res.status}). Try again in a few minutes.`), { code: 'hub-down' });
        }
        if (!res.ok) {
            throw Object.assign(new HubError((body && (body.message || body.error)) || `The Automation Hub answered ${res.status}.`), { code: body && body.code });
        }
        return body || [];
    }

    /**
     * A message for the IvoryOS team through the Hub's contact inquiries (the table its website's
     * contact form writes): {name, email, message}. Used for "Cloud early access" while Cloud is
     * not offered. Insert only; nothing is read back.
     */
    async contactInquiry({ name, email, message }) {
        const token = await this.token().catch(() => null);
        let res;
        try {
            res = await this.fetch(`${this.url}/rest/v1/contact_inquiries`, {
                method: 'POST',
                headers: {
                    apikey: this.key, Authorization: `Bearer ${token || this.key}`,
                    'Content-Type': 'application/json', Prefer: 'return=minimal',
                },
                body: JSON.stringify({ name, email, message }),
            });
        } catch (e) {
            throw unreachable(e, 'IvoryOS', this.online);
        }
        if (res.ok) return true;
        const text = await res.text().catch(() => '');
        let body = null;
        try { body = text ? JSON.parse(text) : null; } catch { /* not JSON */ }
        throw new HubError((body && (body.message || body.error)) || `IvoryOS answered ${res.status}.`);
    }

    /**
     * File a problem report (problemReport.js) in `problem_reports`. Clients may only insert there:
     * no read policy, so the id is made here and is the reference the person is given. A signed-in
     * request is tied to its account by the table's own default (auth.uid()), never by a field sent.
     */
    async fileReport(row) {
        const token = await this.token().catch(() => null);
        let res;
        try {
            res = await this.fetch(`${this.url}/rest/v1/problem_reports`, {
                method: 'POST',
                headers: {
                    apikey: this.key, Authorization: `Bearer ${token || this.key}`,
                    'Content-Type': 'application/json', Prefer: 'return=minimal',
                },
                body: JSON.stringify(row),
            });
        } catch (e) {
            throw unreachable(e, 'IvoryOS', this.online);
        }
        if (res.ok) return { id: row.id };
        const text = await res.text().catch(() => '');
        let body = null;
        try { body = text ? JSON.parse(text) : null; } catch { /* not JSON */ }
        // PGRST205 / 42P01: a Hub database without the problem_reports migration.
        const missing = res.status === 404 || (body && ['PGRST205', '42P01'].includes(body.code));
        throw Object.assign(new HubError(missing
            ? 'IvoryOS cannot take reports here yet.'
            : (body && (body.message || body.error)) || `IvoryOS answered ${res.status}.`), { code: missing ? 'unavailable' : body && body.code });
    }

    /**
     * Rows of a catalog table. `owned`: the table has `visibility` (with the migration) or
     * `is_unlisted` (without it), so it needs the legacy rule on an old database.
     */
    async _rows(table, fields, filters = [], { unlisted = false } = {}) {
        const withOwner = () => this._get(table, [`select=${fields},${OWNER_FIELDS}`, ...filters].join('&'));
        if (this.legacy !== true) {
            try {
                const rows = await withOwner();
                this.legacy = false;
                return rows;
            } catch (e) {
                // 42703: undefined column; PGRST200/204: an unknown relationship (organizations).
                if (!['42703', 'PGRST200', 'PGRST204', 'PGRST100'].includes(e.code) && !/visibility|org_id|organizations/.test(e.message)) throw e;
                this.legacy = true;
            }
        }
        const uid = this.userId();
        const legacyFilters = unlisted
            ? [`or=(is_unlisted.is.null,is_unlisted.eq.false${uid ? `,contributor_id.eq.${uid}` : ''})`]
            : [];
        // `plugin_api` came with the same migration as `visibility`.
        const legacyFields = fields.replace(/,plugin_api\b/, '');
        const rows = await this._get(table, [`select=${legacyFields},contributor_id${unlisted ? ',is_unlisted' : ''}`, ...filters, ...legacyFilters].join('&'));
        return rows.map((r) => ({ ...r, visibility: r.is_unlisted ? 'private' : 'public', org_id: null, organizations: null }));
    }

    async browse() {
        return { modules: await this._rows('modules', SUMMARY_FIELDS, ['order=is_tested_with_ivoryos.desc,name.asc', 'limit=2000'], { unlisted: true }) };
    }

    async search(q, limit = 60) {
        const words = String(q || '').toLowerCase().split(/\s+/).filter(Boolean).slice(0, 6)
            .map((w) => w.replace(/[,()*%\\.:"]/g, '')).filter(Boolean);
        const filters = ['order=is_tested_with_ivoryos.desc,name.asc', `limit=${Math.min(Math.max(Number(limit) || 60, 1), 200)}`];
        if (words.length) {
            const clauses = words.map((w) => `or(name.ilike.*${w}*,description.ilike.*${w}*,pip_name.ilike.*${w}*,module_name.ilike.*${w}*)`);
            filters.push(`and=(${clauses.join(',')})`);
        }
        return { modules: await this._rows('modules', MODULE_FIELDS, filters, { unlisted: true }) };
    }

    async module(id) {
        const [row] = await this._rows('modules', MODULE_FIELDS, [`id=eq.${Number(id)}`], { unlisted: true });
        if (!row) throw new HubError('That driver is not on the Automation Hub, or is not shared with you.');
        return { module: row };
    }

    async deckEntry({ moduleId, name, connection }) {
        if (!/^[A-Za-z][A-Za-z0-9_]*$/.test(String(name || ''))) {
            throw new HubError('Instrument names use letters, digits and underscores, starting with a letter.');
        }
        const { module } = await this.module(moduleId);
        return moduleToDeckEntry({ ...module, requires: await this._requires(module.id) }, String(name), connection || {});
    }

    /**
     * What a module's current version pins beside its package (`module_versions.requires`), or {}.
     * A Hub database without module versions (landing-page-supabase
     * supabase_migrations/20261014_module_versions_and_parts.sql) has nothing to pin.
     */
    async _requires(moduleId) {
        try {
            const [row] = await this._get('module_versions', `select=requires&module_id=eq.${Number(moduleId)}&is_current=is.true`);
            return (row && row.requires) || {};
        } catch (e) {
            // PGRST205 / 42P01: no such table.
            if (['PGRST205', '42P01'].includes(e.code)) return {};
            throw e;
        }
    }

    async platforms() {
        return { platforms: await this._rows('platforms', PLATFORM_FIELDS, ['order=name.asc']) };
    }

    async platform(id) {
        const [platform] = await this._rows('platforms', PLATFORM_FIELDS, [`id=eq.${Number(id)}`]);
        if (!platform) throw new HubError('That platform is not on the Automation Hub, or is not shared with you.');
        const moduleIds = ids(platform.modules);
        const [modules, plugins, templates] = await Promise.all([
            moduleIds.length ? this._rows('modules', MODULE_FIELDS, [`id=in.(${moduleIds.join(',')})`], { unlisted: true }) : [],
            this._rows('plugins', PLUGIN_FIELDS_WITH_API(this), [`platform_ids=cs.{${Number(platform.id)}}`]),
            this._rows('templates', TEMPLATE_FIELDS, [`platform_id=eq.${Number(platform.id)}`], { unlisted: true }),
        ]);
        const found = new Map((await this._withContributors(modules)).map((m) => [Number(m.id), m]));
        return {
            platform: {
                ...platform,
                // In the platform's own order; one the caller may not see is reported, not dropped.
                modules: moduleIds.filter((m) => found.has(m)).map((m) => found.get(m)),
                hiddenModules: moduleIds.filter((m) => !found.has(m)),
                plugins: plugins.map((p) => ({ ...p, entry: pluginToDeckEntry(p) })),
                templates: templates.map(templateSummary),
            },
        };
    }

    /**
     * What an `ivoryos://install` link names (installLink.js), in the shape `platform()` returns so
     * the launcher's platform install screen can show it. Drivers keep the link's order and repeats;
     * an id the caller may not see (not on the Hub, or someone's private row) is reported, not dropped.
     */
    async selection({ modules = [], plugins = [], templates = [] } = {}) {
        const moduleIds = ids(modules);
        const unique = (list) => [...new Set(ids(list))];
        const [moduleRows, pluginRows, templateRows] = await Promise.all([
            moduleIds.length ? this._rows('modules', MODULE_FIELDS, [`id=in.(${unique(moduleIds).join(',')})`], { unlisted: true }) : [],
            ids(plugins).length ? this._rows('plugins', PLUGIN_FIELDS_WITH_API(this), [`id=in.(${unique(plugins).join(',')})`]) : [],
            ids(templates).length ? this._rows('templates', TEMPLATE_FIELDS, [`id=in.(${unique(templates).join(',')})`], { unlisted: true }) : [],
        ]);
        const found = new Map((await this._withContributors(moduleRows)).map((m) => [Number(m.id), m]));
        const seen = (rows) => new Set(rows.map((r) => Number(r.id)));
        const pluginsSeen = seen(pluginRows);
        const templatesSeen = seen(templateRows);
        return {
            selection: {
                modules: moduleIds.filter((m) => found.has(m)).map((m) => found.get(m)),
                hiddenModules: unique(moduleIds).filter((m) => !found.has(m)),
                plugins: pluginRows.map((p) => ({ ...p, entry: pluginToDeckEntry(p) })),
                hiddenPlugins: unique(plugins).filter((p) => !pluginsSeen.has(p)),
                templates: templateRows.map(templateSummary),
                hiddenTemplates: unique(templates).filter((t) => !templatesSeen.has(t)),
            },
        };
    }

    /**
     * Rows with `contributor_name`: who put each driver on the Hub, shown beside it before installing.
     * Best effort: a Hub that will not say (no profiles to read) leaves the rows as they were.
     */
    async _withContributors(rows) {
        const people = [...new Set(rows.map((r) => r.contributor_id).filter((id) => /^[0-9a-f-]{36}$/i.test(String(id || ''))))];
        if (!people.length) return rows;
        try {
            const profiles = await this._get('profiles', `select=id,full_name&id=in.(${people.join(',')})`);
            const names = new Map(profiles.map((p) => [p.id, p.full_name || null]));
            return rows.map((r) => ({ ...r, contributor_name: names.get(r.contributor_id) || null }));
        } catch {
            return rows;
        }
    }

    async plugins() {
        const rows = await this._rows('plugins', PLUGIN_FIELDS_WITH_API(this), ['order=name.asc']);
        return { plugins: rows.map((p) => ({ ...p, entry: pluginToDeckEntry(p) })) };
    }

    async plugin(id) {
        const [row] = await this._rows('plugins', PLUGIN_FIELDS_WITH_API(this), [`id=eq.${Number(id)}`]);
        if (!row) throw new HubError('That plugin is not on the Automation Hub, or is not shared with you.');
        return { plugin: { ...row, entry: pluginToDeckEntry(row) } };
    }

    async templates() {
        const rows = await this._rows('templates', TEMPLATE_FIELDS, ['order=updated_at.desc.nullslast'], { unlisted: true });
        return { templates: rows.map(templateSummary) };
    }

    async template(id) {
        const [row] = await this._rows('templates', TEMPLATE_FIELDS, [`id=eq.${Number(id)}`], { unlisted: true });
        if (!row) throw new HubError('That template is not on the Automation Hub, or is not shared with you.');
        return { template: { ...templateSummary(row), workflow: toEdgeWorkflow(row.workflow_json, row.title || `template_${row.id}`) } };
    }
}

// `plugin_api` arrives with the private-hub migration; an older database has no such column.
function PLUGIN_FIELDS_WITH_API(catalog) {
    return catalog.legacy === true ? PLUGIN_FIELDS : `${PLUGIN_FIELDS},plugin_api`;
}

module.exports = {
    HubCatalog, HubError, DECK_FORMAT,
    requirementFor, pinnedRequirements, argValue, parsePythonCommand, moduleToDeckEntry, pluginToDeckEntry, toEdgeWorkflow, instrumentsUsed, templateSummary,
    builtInStep, fromLegacySteps,
};
