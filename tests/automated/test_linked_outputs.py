"""What a linked workflow saves, seen from the workflows that link it.

A link is flattened into its steps before a run, so every name those steps save is there for later
steps, however many links down it was saved. Three things follow, each wrong before:

- the same name saved again is overwritten, in the run and in its table (four links to one workflow
  used to give four columns, all showing the first link's value);
- a renamed output is another name, and leaves the original alone;
- the pages have to be told what comes up through the links: LT3 links LT2 links LT1, which saves
  `rinsed`, and LT3 was told it got nothing.
"""

import asyncio

import pytest
from httpx import AsyncClient, ASGITransport

from ivoryos_edge import expressions, workflows as wf
from ivoryos_edge.agent.validate import unbound_variables, validate_body
from ivoryos_edge.datasheet import format_run
from ivoryos_edge.queue import unproduced_references
from ivoryos_edge.server import app

from test_workflow_links import body, link, step, workflows_dir, write  # noqa: F401

PIN = lambda version: {"mode": "pinned", "version": version}   # noqa: E731


def flow(method, **args):
    return step("Flow_Control", method, args)


def saving(link_block, **renames):
    return {**link_block, "return_bindings": [{"path": p, "var": v} for p, v in renames.items()]}


def rinse(workflows_dir, **extra):
    write(workflows_dir, "rinse", body(script=[step(args={"volume": "#volume"}, **{"return": "rinsed"}), *extra.get("then", [])]))


def expand(workflows_dir, *blocks):
    return wf.expand_workflow_blocks(list(blocks), workflows_dir)


# --- a rename is another name -------------------------------------------------------------------

def test_a_renamed_output_leaves_the_original_name_alone(workflows_dir):
    rinse(workflows_dir)
    steps = expand(workflows_dir, link("rinse", {"volume": 1}), saving(link("rinse", {"volume": 2}), rinsed="rinsed_2"))
    assert [s["params"]["_return_var"] for s in steps] == ["rinsed", "rinsed_2"]


def test_later_steps_of_the_linked_workflow_read_the_new_name(workflows_dir):
    rinse(workflows_dir, then=[
        step(args={"value": "#rinsed", "nested": {"a": ["#rinsed", "#other"]}}),
        flow("If", condition="rinsed > 1 and 'rinsed' != label"),
        flow("Comment", message="got #rinsed, not #rinsed_total"),
        flow("Set_Variable", variable_name="double", value="rinsed * 2"),
        flow("Set_Variable", variable_name="copy", value="#rinsed"),
        flow("End_If"),
    ])
    steps = expand(workflows_dir, saving(link("rinse", {"volume": 1}), rinsed="r2"))
    p = [s["params"] for s in steps]
    assert p[1]["value"] == "#r2" and p[1]["nested"] == {"a": ["#r2", "#other"]}
    assert p[2]["condition"] == "r2 > 1 and 'rinsed' != label"
    assert p[3]["message"] == "got #r2, not #rinsed_total"
    assert p[4]["value"] == "r2 * 2" and p[5]["value"] == "#r2"
    assert unproduced_references([s for s in steps if s["method"] == "test_method"][:1]) == []


def test_the_callers_own_name_is_not_the_linked_workflows(workflows_dir):
    """`volume = #rinsed` hands in the earlier rinse's value. The linked workflow saves a `rinsed`
    of its own, renamed here: the argument must still read the caller's, before and after it."""
    write(workflows_dir, "rinse", body(script=[
        step(args={"volume": "#volume"}, **{"return": "rinsed"}), step(args={"volume": "#volume", "got": "#rinsed"})]))
    steps = expand(workflows_dir, step(**{"return": "rinsed"}), saving(link("rinse", {"volume": "#rinsed"}), rinsed="r2"))
    assert steps[1]["params"]["volume"] == "#rinsed" and steps[1]["params"]["_return_var"] == "r2"
    assert steps[2]["params"]["volume"] == "#rinsed" and steps[2]["params"]["got"] == "#r2"


def test_a_name_read_before_it_is_saved_is_an_input_not_the_output(workflows_dir):
    write(workflows_dir, "heat", body(script=[step(args={"to": "#temperature"}), step(**{"return": "temperature"})]))
    steps = expand(workflows_dir, saving(link("heat"), temperature="reached"))
    assert steps[0]["params"]["to"] == "#temperature" and steps[1]["params"]["_return_var"] == "reached"


def test_renames_two_links_down_resolve_in_order_and_can_swap(workflows_dir):
    write(workflows_dir, "one", body(script=[step(**{"return": "a, b"})]))
    write(workflows_dir, "two", body(script=[saving(link("one"), a="x"), step(args={"v": "#x"})]))
    steps = expand(workflows_dir, saving(link("two"), x="final"))
    assert steps[0]["params"]["_return_var"] == "final, b" and steps[1]["params"]["v"] == "#final"
    swapped = expand(workflows_dir, saving(link("one"), a="b", b="a"))
    assert swapped[0]["params"]["_return_var"] == "b, a"


def test_names_in_an_expression():
    rename = lambda text: expressions.rename_names(text, {"a": "b", "b": "a"})   # noqa: E731
    assert rename("a + b * a(1)") == "b + a * a(1)"
    assert rename("""f"vial_{a}" + 'a' + x.a""") == """f"vial_{b}" + 'a' + x.a"""


# --- what comes up through the links ------------------------------------------------------------

def test_inputs_and_outputs_come_up_through_every_link(workflows_dir):
    rinse(workflows_dir)
    write(workflows_dir, "wash", body(script=[link("rinse", {"volume": "#wash_volume"}, ref=PIN(1)), step(args={"v": "#rinsed"})]))
    write(workflows_dir, "screen", body(script=[saving(link("wash", {"wash_volume": 3}, ref=PIN(1)), rinsed="washed")]))

    leaves = lambda inst, method: [{"path": "", "type": "float", "numeric": True}]   # noqa: E731
    got = wf.link_map(workflows_dir, "screen", leaves_of=leaves)
    assert got["inputs"] == [] and got["open"] == []
    assert got["outputs"] == [{"path": "washed", "type": "float", "numeric": True, "via": ["wash", "rinse"]}]
    wash = got["uses"][0]
    # `rinsed` is read after a link saves it: a reuse, not something to fill in.
    assert [i["name"] for i in wash["inputs"]] == ["wash_volume"]
    assert [o["path"] for o in wash["outputs"]] == ["rinsed"]
    assert [i["name"] for i in wash["uses"][0]["inputs"]] == ["volume"]


def test_a_pinned_link_gives_what_its_version_saves(workflows_dir):
    rinse(workflows_dir)
    write(workflows_dir, "rinse", body(script=[step(**{"return": "other"})]))
    write(workflows_dir, "wash", body(script=[link("rinse", ref=PIN(1))]))
    got = wf.link_map(workflows_dir, "wash")
    assert [o["path"] for o in got["outputs"]] == ["rinsed"]


def test_an_input_nothing_on_the_way_fills_in_is_open(workflows_dir):
    rinse(workflows_dir)
    write(workflows_dir, "wash", body(script=[link("rinse")]))
    write(workflows_dir, "screen", body(script=[link("wash")]))
    assert wf.link_map(workflows_dir, "screen")["open"] == [{"name": "volume", "via": ["wash", "rinse"]}]
    # Saved earlier by the workflow linking it: the run reads that.
    write(workflows_dir, "fed", body(script=[step(**{"return": "volume"}), link("wash")]))
    assert wf.link_map(workflows_dir, "fed")["open"] == []


def test_prep_is_not_part_of_what_a_step_saves(workflows_dir):
    write(workflows_dir, "w", body(prep=[step(args={"a": "#setup"}, **{"return": "tare"})], script=[step(args={"b": "#tare"}, **{"return": "mass"})]))
    got = wf.link_map(workflows_dir, "w")
    assert [o["path"] for o in got["outputs"]] == ["mass"]
    assert [(i["name"], i["main"]) for i in got["inputs"]] == [("tare", True), ("setup", False)]


def test_reading_what_a_linked_workflow_saves_is_not_a_missing_input(workflows_dir):
    rinse(workflows_dir)
    heads = {"rinse": wf.read_head(workflows_dir, "rinse")}
    heads["wash"] = wf_wash = body(script=[link("rinse", {"volume": 1}), step(args={"value": "#rinsed"})])
    assert unbound_variables(wf_wash, resolve_workflow=heads.get) == []
    issues = validate_body(body(script=[link("wash")]), {}, list(heads), heads.get)
    assert not [i for i in issues if "rinsed" in i["message"]]


# --- the run and its table ----------------------------------------------------------------------

@pytest.mark.asyncio
async def test_the_run_and_its_table_agree_on_overwritten_and_renamed_names():
    async with AsyncClient(transport=ASGITransport(app=app), base_url="http://test") as ac:
        app.state.instruments["dummy"].counter = 0
        count = {"id": 1, "uuid": 1, "instrument": "dummy", "action": "counting_method", "args": {}, "arg_types": {}, "return": "n"}
        saved = await ac.post("/api/workflows/Count once", json={"description": "", "prep": [], "cleanup": [], "script": [count]})
        assert saved.status_code == 200, saved.text
        one = {"instrument": wf.LIBRARY_INSTRUMENT, "method": "Count once", "params": {}}
        resp = await ac.post("/api/queue/runs", json={"name": "Counts", "parameters": {"type": "Simple"}, "sequence": [
            one, one, {**one, "returnBindings": [{"path": "n", "var": "n_kept"}]},
            {"instrument": "dummy", "method": "echo_method", "params": {"value": "#n"}, "returnVar": "seen"},
        ]})
        assert resp.status_code == 200, resp.text
        for _ in range(80):
            run = (await ac.get(f"/api/queue/runs/{resp.json()['run_id']}")).json()
            if run["status"] in ("completed", "error", "cancelled"):
                break
            await asyncio.sleep(0.05)
        assert run["status"] == "completed", run
        results = [s["outputs"]["result"] for s in run["steps"]]
        sheet = format_run(run)
        row = dict(zip(sheet["variables"], sheet["rows"][0]["values"]))
        # Three calls, each with its own record; two columns; and `#n` read what the table shows.
        assert sheet["variables"] == ["n", "n_kept", "seen"]
        assert row["n"] == results[1] and row["n_kept"] == results[2] and results[1] != results[2]
        assert str(row["n"]) in str(results[3])
