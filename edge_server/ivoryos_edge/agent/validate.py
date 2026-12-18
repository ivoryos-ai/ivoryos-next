"""Check a workflow body against the live deck, before a human is asked to look at it.

The point of this module is that a language model's output is a *proposal*, not an edit. Every
mistake it can plausibly make while translating a protocol — inventing a method, omitting a
required argument, writing "65 C" where a float belongs, referencing a variable no earlier step
produces, leaving an If unclosed, pointing an objective at a field that is a string — is
mechanically detectable against the schema the deck already publishes. Catching them here means
the scientist reviews a workflow that at least *runs*, and the agent gets told precisely what to
fix instead of being asked to guess from a stack trace.

Deliberately not a linter for style: everything reported is something that would fail, or
silently do the wrong thing, on real hardware.
"""

import re

from ivoryos_edge.introspection import DEFAULT_MARKER, NONE_MARKER, match_choice

from ivoryos_edge import expressions
from ivoryos_edge.agent.deck import (
    FLOW_CONTROL_INSTRUMENT,
    FLOW_CONTROL_METHODS,
    LIBRARY_INSTRUMENT,
)
from ivoryos_edge.introspection import parse_container_text
from ivoryos_edge.queue import set_variable_reads
from ivoryos_edge.workflows import disabled_indexes, linked_outputs

PHASES = ("prep", "script", "cleanup")

_VAR_RE = re.compile(r"#(\w+)")
# Python keywords and literals that may appear bare in an If/While condition and are not
# variable references — `while x < 10 and not done` must not demand a variable named `and`.
_CONDITION_WORDS = {
    "and", "or", "not", "in", "is", "if", "else", "True", "False", "None",
    "abs", "min", "max", "round", "len", "int", "float", "str", "bool",
}


def _check_set_variable(where, params, issues, known_vars):
    """A Set_Variable step: a name Python accepts, a value it can compute from what exists by
    then. Runs the step's own rule (queue.set_variable_reads, expressions.py), so what is said
    here is what the run would say."""
    name = str(params.get("variable_name") or "").strip()
    if name and not name.isidentifier():
        issues.append(_issue(
            "error", where, f"'{name}' cannot be a variable name.",
            hint="Letters, digits and _, not starting with a digit (e.g. `sample_count`).",
        ))
    kind = str(params.get("type") or "auto").strip().lower()
    value = params.get("value")
    if isinstance(value, str) and value.strip() and kind != "str" \
            and not expressions.REFERENCE.fullmatch(value) and "value" not in (params.get("_vars") or {}):
        if value.strip().startswith("#"):
            issues.append(_issue(
                "error", where, f"The value '{value}' starts with '#' but is not one variable name.",
                hint="Write variables by bare name in an expression, e.g. `volume * 2`, not `#volume * 2`.",
            ))
        try:
            expressions.check(value)
        except expressions.ExpressionError as e:
            issues.append(_issue("error", where, str(e)))
    for ref in set_variable_reads(params):
        if ref not in known_vars:
            issues.append(_issue(
                "warning", where, f"The value reads '{ref}', which no earlier step produces.",
                hint="Set it in an earlier step, or read a spreadsheet/optimizer input as a lone #name.",
            ))
    if name:
        known_vars.add(name)


def _issue(severity, where, message, hint=None, **extra):
    out = {"severity": severity, "where": where, "message": message}
    if hint:
        out["hint"] = hint
    out.update(extra)
    return out


def _block_instrument(block):
    return (block.get("instrument") or block.get("module") or "").strip()


def _block_method(block):
    return (block.get("action") or block.get("method") or "").strip()


def _block_params(block):
    params = block.get("args")
    if params is None:
        params = block.get("params")
    return params or {}


def _is_reference(value):
    return isinstance(value, str) and value.strip().startswith("#")


def _is_numeric_type(info):
    """A field that takes a number: an int or a float, however it was written (`Optional[int]`),
    and nothing else. "int" in the type's name used to decide it, so a `Dict[str, int]` was told
    its dict was not a number."""
    if not isinstance(info, dict):
        return False
    if info.get("numeric"):
        return True
    if info.get("is_mapping") or info.get("is_list") or info.get("is_object"):
        return False
    name = str(info.get("type", "")).strip()
    inner = re.fullmatch(r"Optional\[(.*)\]", name)
    if inner:
        name = inner.group(1).strip()
    return name in ("int", "float")


def _is_bool_type(info):
    """`bool` or `Optional[bool]`, and not a list, dict or object of them. Its `options` (True,
    False) are a dropdown for the pages, not choices to match: matched as choices, a step holding
    True (the value itself) or "true" was refused, on every bool argument."""
    if not isinstance(info, dict) or info.get("is_mapping") or info.get("is_list") or info.get("is_object"):
        return False
    name = str(info.get("type", "")).strip()
    inner = re.fullmatch(r"Optional\[(.*)\]", name)
    if inner:
        name = inner.group(1).strip()
    return name == "bool"


def _bool_ok(value):
    """What the cast takes for a bool (introspection._cast_bool): a bool, or True/False as text
    in any case."""
    return isinstance(value, bool) or (isinstance(value, str) and value.strip().lower() in ("true", "false"))


def _value_problem(info, value):
    """Why `value` does not fit a key, value or item of a container, or None. A `#name` is a
    reference, checked once the run puts a value there."""
    if not isinstance(info, dict) or value is None or _is_reference(value):
        return None
    if _is_numeric_type(info) and not _numeric_ok(value):
        return f"is not a number ({info.get('type')})"
    if _is_bool_type(info):
        return None if _bool_ok(value) else "is not True or False"
    options = info.get("options")
    if options and not _is_reference(value):
        # By label, value or value's text (introspection.match_choice): an Enum value inside a
        # dict or a list is written by its member's name, as anywhere else.
        choices = info.get("choices") or [{"label": str(o), "value": o} for o in options]
        if match_choice(choices, value) is None:
            return f"is not one of {[str(c.get('label', c.get('value'))) for c in choices]}"
    return _container_problem(info, value)


def _container_problem(info, value):
    """Why `value` is not the dict or list the schema asks for (`is_mapping` / `is_list`, with
    `key_type`, `value_type`, `item_type` or `items`: introspection.py), or None. Text is read as
    the edge reads it at the call (JSON or Python's literal), so what passes here runs."""
    kind = "dict" if info.get("is_mapping") else "list" if info.get("is_list") else None
    if kind is None:
        return None
    given = parse_container_text(value) if isinstance(value, str) else value
    if kind == "dict":
        if not isinstance(given, dict):
            return f"expects a dict ({info.get('type')}), written like {{\"name\": 1}}, but got {value!r}"
        for key, item in given.items():
            problem = _value_problem(info.get("key_type"), key)
            if problem:
                return f"key {key!r} {problem}"
            problem = _value_problem(info.get("value_type"), item)
            if problem:
                return f"value {item!r} of {key!r} {problem}"
        return None
    if isinstance(given, dict) or not isinstance(given, (list, tuple, set, frozenset)):
        return f"expects a list ({info.get('type')}), written like [1, 2], but got {value!r}"
    fixed = info.get("items")
    for i, item in enumerate(given):
        sub = fixed[i] if fixed and i < len(fixed) else info.get("item_type")
        problem = _value_problem(sub, item)
        if problem:
            return f"item {i + 1} ({item!r}) {problem}"
    return None


def _numeric_ok(value):
    if isinstance(value, bool):
        return False
    if isinstance(value, (int, float)):
        return True
    try:
        float(str(value).strip())
        return True
    except (TypeError, ValueError):
        return False


def _flatten_return_names(block):
    names = [n.strip() for n in str(block.get("return") or block.get("returnVar") or "").split(",")]
    names = [n for n in names if n]
    bindings = block.get("return_bindings") or block.get("returnBindings") or []
    for b in bindings:
        var = (b or {}).get("var")
        if var and var not in names:
            names.append(var)
    return names


def _check_params(where, entry, params, issues, known_vars, instrument, method):
    schema_params = (entry.get("parameters") or {})

    for name, info in schema_params.items():
        if not info.get("required", True):
            continue
        if "default" in info:
            continue
        value = params.get(name)
        # `Optional[int]` with no default: None is the value the annotation invites, not a gap.
        if name in params and value is None and info.get("optional"):
            continue
        # A text argument given as blank is the empty string (ground truth T9), and the <None>
        # marker is a value (None, on purpose): neither is a gap.
        if isinstance(value, str) and (value == NONE_MARKER or (value.strip() == "" and str(info.get("type", "")) == "str")):
            continue
        if value is None or (isinstance(value, str) and value.strip() == ""):
            issues.append(_issue(
                "error", where,
                f"{instrument}.{method} needs a value for '{name}' ({info.get('type', 'Any')}).",
                hint="Give it a literal value, or '#name' to take it from an earlier step.",
            ))

    for name, value in params.items():
        if name.startswith("_"):
            continue
        info = schema_params.get(name)
        if info is None:
            if entry.get("accepts_kwargs"):
                # The method takes **kwargs, so arguments outside the listed ones are real and
                # get forwarded. Nothing here can say whether this particular one is meaningful.
                continue
            issues.append(_issue(
                "error", where,
                f"{instrument}.{method} has no parameter '{name}'.",
                hint=("Parameters are: " + ", ".join(sorted(schema_params)) if schema_params
                      else "This method takes no parameters."),
            ))
            continue

        if _is_reference(value):
            ref = value.strip()[1:].strip()
            if not ref:
                issues.append(_issue("error", where, f"'{name}' is a bare '#' with no variable name."))
            elif ref not in known_vars:
                # Not an error: an optimization run supplies these per trial, and the Configure
                # page fills them from a spreadsheet. It is only wrong if nothing ever sets it,
                # which this function cannot know.
                issues.append(_issue(
                    "warning", where,
                    f"'{name}' reads #{ref}, which no earlier step produces.",
                    hint=("It must come from the optimizer, the spreadsheet, or a "
                          "User_Input step — otherwise the run stops here."),
                ))
            continue

        # Nothing given: either reported as missing above (required) or "leave the default" /
        # a deliberate None (optional), or the <None> / <default> markers saying one of those on
        # purpose. None of them is a number or a choice to check.
        if value is None or (isinstance(value, str) and value.strip() in ("", NONE_MARKER, DEFAULT_MARKER)):
            continue
        if _is_numeric_type(info) and not _numeric_ok(value):
            unit = info.get("unit")
            issues.append(_issue(
                "error", where,
                f"'{name}' expects a number ({info.get('type')}{f', in {unit}' if unit else ''}) but got {value!r}.",
                hint=(f"Write the bare number in {unit}, with no unit text — 65, not '65 {unit}'." if unit
                      else "Write the bare number, with no unit — 65, not '65 C'."),
            ))

        if _is_bool_type(info):
            if not _bool_ok(value):
                issues.append(_issue(
                    "error", where, f"'{name}' expects True or False but got {value!r}.",
                    hint="Write true or false (JSON), or the text True or False.",
                ))
            continue

        options = info.get("options")
        if options and not _is_reference(value):
            # By label, value or value's text (introspection.match_choice), the way the cast and
            # the guard read it: a workflow stores an Enum member's name, and `str()` against the
            # values called every such workflow broken.
            choices = info.get("choices") or [{"label": str(o), "value": o} for o in options]
            if match_choice(choices, value) is None:
                allowed = [str(c.get("label", c.get("value"))) for c in choices]
                issues.append(_issue(
                    "error", where,
                    f"'{name}' must be one of {allowed}, not {value!r}.",
                ))

        # A dict or a list, with its keys, values or items checked by their own types.
        problem = _container_problem(info, value)
        if problem:
            issues.append(_issue(
                "error", where, f"'{name}' {problem}.",
                hint=("Write it as JSON, with double quotes: {\"name\": 1.5}." if info.get("is_mapping")
                      else "Write it as JSON: [1, 2, 3]."),
            ))


def _check_returns(where, entry, block, issues, instrument, method):
    bindings = block.get("return_bindings") or block.get("returnBindings") or []
    if not bindings:
        return
    paths = {r["path"] for r in (entry.get("return_paths") or [])}
    numeric = {r["path"] for r in (entry.get("return_paths") or []) if r.get("numeric")}
    for binding in bindings:
        path = (binding or {}).get("path", "")
        var = (binding or {}).get("var")
        if not var:
            issues.append(_issue("error", where, f"A return binding on {instrument}.{method} has no variable name."))
            continue
        if paths and path not in paths:
            issues.append(_issue(
                "error", where,
                f"{instrument}.{method} has no result field '{path}'.",
                hint="Available fields: " + ", ".join(sorted(p or "(the result itself)" for p in paths)),
            ))
        elif path and path not in numeric:
            # Worth saying out loud: it is legal, and it is the single thing that quietly stops
            # an optimization run from having the objective the author thought they configured.
            issues.append(_issue(
                "info", where,
                f"'{var}' saves {instrument}.{method}'s '{path}', which is not a number.",
                hint="It can be passed to later steps but cannot be an optimization objective.",
            ))


def validate_body(body, schema, known_workflows=(), resolve_workflow=None, check_fields=None):
    """Return a list of issues, most severe first. An empty list means the body is runnable.

    `schema` is the live instrument schema (`app.state.instrument_schemas`). `known_workflows`
    names the saved workflows a `Library Workflows` step may call, and `resolve_workflow` reads
    one's body by name — supply it and a link's arguments are checked too, not just its target.
    `check_fields(instrument, method, params)` returns the safety limits a step's literal values
    break (safety.Guard.check_params). The agent passes it, so a model that writes 200 C is told
    the limit instead of handing a person a workflow the edge will refuse. The Library's
    compatibility check does not: its verdict is cached on the deck's shape, and a limit is not
    part of that.
    """
    issues = []
    body = body or {}

    if not any((body.get(phase) or []) for phase in PHASES):
        issues.append(_issue(
            "error", "body",
            "The workflow has no steps.",
            hint="Put the repeated part of the protocol in 'script'.",
        ))

    # Variables are only in scope after the step that produces them, and phases always run
    # prep -> script -> cleanup, so scope accumulates across them in that order.
    known_vars = set()
    flow_stack = []

    for phase in PHASES:
        blocks = body.get(phase) or []
        if not isinstance(blocks, list):
            issues.append(_issue("error", phase, f"'{phase}' must be a list of steps."))
            continue

        # A disabled step is not part of the workflow (workflows.active_blocks): it is not checked,
        # and what it would have saved is not in scope for the steps after it.
        off = disabled_indexes(blocks)

        for index, block in enumerate(blocks):
            where = f"{phase}[{index}]"
            if index in off:
                continue
            if not isinstance(block, dict):
                issues.append(_issue("error", where, "A step must be an object."))
                continue

            instrument = _block_instrument(block)
            method = _block_method(block)
            params = _block_params(block)

            if not instrument or not method:
                issues.append(_issue("error", where, "A step needs both an instrument and a method."))
                continue

            if instrument in (FLOW_CONTROL_INSTRUMENT, "Flow Control"):
                entry = FLOW_CONTROL_METHODS.get(method)
                if entry is None:
                    issues.append(_issue(
                        "error", where,
                        f"There is no flow-control block called '{method}'.",
                        hint="Available: " + ", ".join(sorted(FLOW_CONTROL_METHODS)),
                    ))
                    continue

                if method == "If":
                    flow_stack.append(("If", where))
                elif method == "While":
                    flow_stack.append(("While", where))
                elif method == "Else":
                    if not flow_stack or flow_stack[-1][0] != "If":
                        issues.append(_issue("error", where, "'Else' is not inside an 'If'."))
                elif method == "End_If":
                    if not flow_stack or flow_stack[-1][0] != "If":
                        issues.append(_issue("error", where, "'End_If' has no matching 'If'."))
                    else:
                        flow_stack.pop()
                elif method == "End_While":
                    if not flow_stack or flow_stack[-1][0] != "While":
                        issues.append(_issue("error", where, "'End_While' has no matching 'While'."))
                    else:
                        flow_stack.pop()

                _check_params(where, entry, params, issues, known_vars, instrument, method)

                if method == "User_Input":
                    var_name = str(params.get("variable_name") or "").strip()
                    if var_name:
                        known_vars.add(var_name)
                if method == "Set_Variable":
                    _check_set_variable(where, params, issues, known_vars)
                if method in ("If", "While"):
                    for ref in _VAR_RE.findall(str(params.get("condition") or "")):
                        if ref not in known_vars:
                            issues.append(_issue(
                                "warning", where,
                                f"The condition reads #{ref}, which no earlier step produces.",
                            ))
                    # A condition written as bare names (`temperature > 40`) is the documented
                    # form, so check those too rather than only the '#name' ones.
                    bare = set(re.findall(r"\b[A-Za-z_]\w*\b", str(params.get("condition") or "")))
                    for ref in sorted(bare - _CONDITION_WORDS - known_vars):
                        if f"#{ref}" not in str(params.get("condition") or ""):
                            issues.append(_issue(
                                "warning", where,
                                f"The condition mentions '{ref}', which no earlier step produces.",
                                hint="Conditions read variables by bare name, e.g. `yield_percent > 80`.",
                            ))
                continue

            if instrument == LIBRARY_INSTRUMENT:
                if known_workflows and method not in known_workflows:
                    issues.append(_issue(
                        "error", where,
                        f"There is no saved workflow called '{method}'.",
                        hint="Available: " + ", ".join(sorted(known_workflows)),
                    ))
                elif resolve_workflow is not None:
                    # A linked workflow is a call, and its open '#variables' are its arguments:
                    # the expander substitutes them from this step's args by name. Checking only
                    # that the target exists would leave the one error decomposition actually
                    # introduces — calling a sub-protocol without telling it the volume — to be
                    # discovered at run time instead of here.
                    try:
                        target = resolve_workflow(method)
                    except Exception:
                        target = None
                    if target:
                        needed = unbound_variables(target, resolve_workflow=resolve_workflow)
                        supplied = set(params) | known_vars
                        for var in needed:
                            if var not in supplied:
                                issues.append(_issue(
                                    "error", where,
                                    f"'{method}' needs a value for '{var}', which this step does not pass.",
                                    hint=(f"Add \"{var}\": <value> to this step's args, or '#{var}' "
                                          f"to take it from an earlier step."),
                                ))
                        extra = [k for k in params if k not in needed and not k.startswith("_")]
                        if extra and needed:
                            issues.append(_issue(
                                "warning", where,
                                f"'{method}' does not use: " + ", ".join(sorted(extra)) + ".",
                                hint="Its inputs are: " + ", ".join(needed) + ".",
                            ))
                known_vars.update(_flatten_return_names(block))
                if resolve_workflow is not None:
                    # What it saves under its own names too: nothing on the step lists those.
                    known_vars.update(linked_outputs(block, resolve_workflow))
                continue

            instrument_schema = schema.get(instrument)
            if instrument_schema is None:
                issues.append(_issue(
                    "error", where,
                    f"There is no instrument called '{instrument}' on this deck.",
                    hint="Available: " + ", ".join(sorted(schema)),
                ))
                continue

            entry = instrument_schema.get(method)
            if entry is None:
                issues.append(_issue(
                    "error", where,
                    f"'{instrument}' has no method '{method}'.",
                    hint="Available: " + ", ".join(sorted(instrument_schema)),
                ))
                continue

            _check_params(where, entry, params, issues, known_vars, instrument, method)
            _check_returns(where, entry, block, issues, instrument, method)
            if check_fields is not None:
                for message in check_fields(instrument, method, params):
                    issues.append(_issue(
                        "error", where, message,
                        hint="This deck's safety guard refuses it. Use a value inside the limit.",
                    ))
            known_vars.update(_flatten_return_names(block))

    for kind, where in flow_stack:
        issues.append(_issue(
            "error", where,
            f"'{kind}' is never closed.",
            hint=f"Add an 'End_{kind}' step after the block it controls.",
        ))

    order = {"error": 0, "warning": 1, "info": 2}
    issues.sort(key=lambda i: order.get(i["severity"], 3))
    return issues


def summarise(issues):
    """A one-line verdict, for a model that has just been handed a list of issues."""
    errors = [i for i in issues if i["severity"] == "error"]
    warnings = [i for i in issues if i["severity"] == "warning"]
    if errors:
        return f"{len(errors)} error(s) must be fixed before this can run."
    if warnings:
        return f"No errors. {len(warnings)} warning(s) — check these are supplied at run time."
    return "Valid against the current deck."


def unbound_variables(body, schema=None, resolve_workflow=None):
    """The '#variables' a body reads that nothing inside it ever sets. With `resolve_workflow`,
    what a workflow it links saves counts as set: the run binds it like any step's result.

    These are not errors in a saved workflow — they are how it stays reusable: the Configure
    page fills them from a spreadsheet and an optimization run fills them per trial. They *are*
    errors for a plain one-shot run, which has nothing to fill them from, so a run request has
    to either supply them or be refused. Finding that out before dispatch rather than four
    steps into a reaction is the entire point.
    """
    known = set()
    unbound = []

    def note(name):
        if name and name not in known and name not in unbound:
            unbound.append(name)

    def walk(value):
        if isinstance(value, str):
            stripped = value.strip()
            if stripped.startswith("#"):
                note(stripped[1:].strip())
        elif isinstance(value, dict):
            for item in value.values():
                walk(item)
        elif isinstance(value, list):
            for item in value:
                walk(item)

    for phase in PHASES:
        for block in (body or {}).get(phase) or []:
            if not isinstance(block, dict):
                continue
            params = _block_params(block)
            instrument = _block_instrument(block)
            method = _block_method(block)

            if instrument in (FLOW_CONTROL_INSTRUMENT, "Flow Control") and method == "Set_Variable":
                # An expression reads bare names, as a condition does; a lone '#name' is a reference.
                for ref in set_variable_reads(params):
                    note(ref)
            elif instrument in (FLOW_CONTROL_INSTRUMENT, "Flow Control") and method in ("If", "While"):
                # A condition reads bare names rather than '#name', so those are checked too.
                condition = str(params.get("condition") or "")
                for ref in _VAR_RE.findall(condition):
                    note(ref)
                for ref in re.findall(r"\b[A-Za-z_]\w*\b", condition):
                    if ref not in _CONDITION_WORDS and f"#{ref}" not in condition:
                        note(ref)
            else:
                walk(params)

            if instrument in (FLOW_CONTROL_INSTRUMENT, "Flow Control") and method in ("User_Input", "Set_Variable"):
                var_name = str(params.get("variable_name") or "").strip()
                if var_name:
                    known.add(var_name)
            known.update(_flatten_return_names(block))
            if resolve_workflow is not None and instrument == LIBRARY_INSTRUMENT:
                known.update(linked_outputs(block, resolve_workflow))

    return unbound
