"""A step switched off in the Designer is never run, and is not part of what a workflow is.

Issue 123. "Disable step" used to be a mark on the canvas only: the Designer's own Run left the
step out, while Once, Iterate and Optimize read the same canvas whole and ran it, and a save
dropped the mark, so the step came back switched on, also wherever the workflow was linked.

Now it is saved as `disabled: true`, and the edge, the last line before hardware, leaves such a
step out of everything it expands: what a page posts, and a linked workflow's own saved steps,
which no page sent. To the steps after it, what a disabled step would have saved is a name nothing
saves: an input.
"""

import json
from pathlib import Path

import pytest
from httpx import AsyncClient, ASGITransport

from ivoryos_edge import workflows as wf
from ivoryos_edge.agent.validate import validate_body
from ivoryos_edge.queue import unproduced_references
from ivoryos_edge.server import app

from test_workflow_links import body, link, step, workflows_dir, write  # noqa: F401

CASES = json.loads((Path(__file__).parents[1] / "fixtures" / "disabled_steps.json").read_text(encoding="utf-8"))["cases"]


def flow(method, **extra):
    return step("Flow_Control", method, extra.pop("args", {}), **extra)


def off(block):
    return {**block, "disabled": True}


def expand(workflows_dir, *blocks, **kwargs):
    return wf.expand_workflow_blocks(list(blocks), workflows_dir, **kwargs)


# --- the rule, shared with the pages ------------------------------------------------------------

@pytest.mark.parametrize("case", CASES, ids=[c["name"] for c in CASES])
def test_which_steps_are_switched_on(case):
    assert [s["label"] for s in wf.active_blocks(case["steps"])] == case["active"]
    labels = [s["label"] for s in case["steps"]]
    assert sorted(wf.disabled_indexes(case["steps"])) == [i for i, n in enumerate(labels) if n not in case["active"]]


def test_a_list_with_nothing_switched_off_is_returned_as_it_is():
    steps = [step(), step()]
    assert wf.active_blocks(steps) == steps
    assert wf.active_blocks(None) == []


# --- nothing runs a disabled step ---------------------------------------------------------------

def test_a_disabled_step_posted_to_the_edge_is_not_expanded(workflows_dir):
    steps = expand(workflows_dir, step(args={"n": 1}), off(step(args={"n": 2})), step(args={"n": 3}))
    assert [s["params"]["n"] for s in steps] == [1, 3]


def test_a_linked_workflows_disabled_steps_do_not_run(workflows_dir):
    """The case no page can cover: a link runs another workflow's saved steps."""
    write(workflows_dir, "wash", body(
        prep=[off(step(args={"n": "prep"}))],
        script=[step(args={"n": 1}), off(step(args={"n": 2})), step(args={"n": 3})],
        cleanup=[step(args={"n": "cleanup"})],
    ))
    assert [s["params"]["n"] for s in expand(workflows_dir, link("wash"))] == [1, 3, "cleanup"]


def test_a_disabled_link_is_not_followed(workflows_dir):
    write(workflows_dir, "wash", body(script=[step()]))
    resolved = []
    assert expand(workflows_dir, off(link("wash")), resolved=resolved) == []
    assert resolved == []


def test_a_disabled_if_in_a_linked_workflow_takes_its_block(workflows_dir):
    write(workflows_dir, "check", body(script=[
        step(args={"n": 1}),
        off(flow("If", args={"condition": "x > 1"})), step(args={"n": 2}), flow("End_If"),
        step(args={"n": 3}),
    ]))
    steps = expand(workflows_dir, link("check"))
    assert [s["method"] for s in steps] == ["test_method", "test_method"]
    assert [s["params"]["n"] for s in steps] == [1, 3]


def test_a_disabled_step_two_links_down_does_not_run(workflows_dir):
    write(workflows_dir, "inner", body(script=[step(args={"n": 1}), off(step(args={"n": 2}))]))
    write(workflows_dir, "outer", body(script=[link("inner"), step(args={"n": 3})]))
    assert [s["params"]["n"] for s in expand(workflows_dir, link("outer"))] == [1, 3]


# --- it is saved, and saving it is an edit ------------------------------------------------------

def test_switching_a_step_off_is_an_edit(workflows_dir):
    on = body(script=[step(), step()])
    switched = body(script=[step(), off(step())])
    assert wf.body_hash(on) != wf.body_hash(switched)
    write(workflows_dir, "wash", on)
    write(workflows_dir, "wash", switched)
    head = wf.read_head(workflows_dir, "wash")
    assert head["version"] == 2
    assert [bool(b.get("disabled")) for b in head["script"]] == [False, True]


# --- what the workflow takes and saves ----------------------------------------------------------

def io(workflows_dir, wf_body):
    found = wf.workflow_io(wf_body, wf._Bodies(workflows_dir).read)
    return [i["name"] for i in found["inputs"]], [o["path"] for o in found["outputs"]]


def test_what_a_disabled_step_would_have_saved_becomes_an_input(workflows_dir):
    measure = step(action="measure", **{"return": "mass"})
    use = step(args={"amount": "#mass"})
    assert io(workflows_dir, body(script=[measure, use])) == ([], ["mass"])
    assert io(workflows_dir, body(script=[off(measure), use])) == (["mass"], [])


def test_a_disabled_step_asks_for_nothing(workflows_dir):
    assert io(workflows_dir, body(script=[off(step(args={"volume": "#volume"})), step(args={"rate": "#rate"})])) == (["rate"], [])


def test_a_disabled_set_variable_or_user_input_leaves_its_name_open(workflows_dir):
    use = step(args={"amount": "#target"})
    for method in ("Set_Variable", "User_Input"):
        setter = flow(method, args={"variable_name": "target", "value": "5"})
        assert io(workflows_dir, body(script=[setter, use]))[0] == []
        assert io(workflows_dir, body(script=[off(setter), use]))[0] == ["target"]


def test_the_step_linking_a_workflow_is_asked_for_what_its_disabled_step_saved(workflows_dir):
    write(workflows_dir, "dose", body(script=[
        off(step(action="measure", **{"return": "mass"})), step(args={"amount": "#mass"}),
    ]))
    steps = expand(workflows_dir, link("dose", {"mass": 2.5}))
    assert [s["params"]["amount"] for s in steps] == [2.5]
    # Left unfilled, the run is refused before anything moves rather than failing at that step.
    assert unproduced_references(expand(workflows_dir, link("dose"))) != []


# --- a disabled step is not checked -------------------------------------------------------------

SCHEMA = {"pump": {"dispense": {"parameters": {"volume": {"type": "float", "required": True}}, "return_paths": []}}}


def problems(wf_body):
    return [i for i in validate_body(wf_body, SCHEMA) if i["severity"] == "error"]


def test_a_broken_step_that_is_switched_off_does_not_break_the_workflow():
    good = step("pump", "dispense", {"volume": 1})
    gone = step("pump", "no_such_method", {})
    empty = step("pump", "dispense", {})
    assert problems(body(script=[good, gone])) and problems(body(script=[good, empty]))
    assert problems(body(script=[good, off(gone), off(empty)])) == []


def test_a_disabled_if_is_not_an_unbalanced_one():
    wf_body = body(script=[
        step("pump", "dispense", {"volume": 1}),
        off(flow("If", args={"condition": "1 > 0"})), step("pump", "gone", {}), flow("End_If"),
    ])
    assert problems(wf_body) == []


# --- through the door the pages use -------------------------------------------------------------

@pytest.mark.asyncio
async def test_the_preview_leaves_disabled_steps_out():
    """`/api/workflows/expand` is what the run preview shows as "exactly what will be queued"."""
    comment = {"instrument": "Flow_Control", "action": "Comment", "args": {"message": "hello"}, "disabled": True}
    sleep = {"instrument": "Flow_Control", "action": "Sleep", "args": {"duration": 0}}
    async with AsyncClient(transport=ASGITransport(app=app), base_url="http://test") as ac:
        res = await ac.post("/api/workflows/expand", json={"prep": [], "sequence": [comment, sleep], "cleanup": [comment]})
        assert res.status_code == 200, res.text
        data = res.json()
    flat = json.dumps(data)
    assert "Sleep" in flat and "Comment" not in flat
