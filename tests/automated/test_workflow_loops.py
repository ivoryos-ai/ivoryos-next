"""A workflow that leads back to itself: told on the canvas before it is saved, and refused when
its canvas is run, whichever version its links are pinned to.

Links are pinned when they are dragged in, so L2 using L1 v1, and L1 v2 then using L2 v1, does end:
the inner L1 is the old one. It ran from L1's own canvas, with the old L1 inside the new, while
saving said it never would and every other way of running it refused. The run knew which workflows
it had gone through, but not which one it had started from.
"""

import pytest
from httpx import AsyncClient, ASGITransport

from ivoryos_edge import workflows as wf
from ivoryos_edge.server import app

from test_workflow_links import body, link, step, workflows_dir, write  # noqa: F401

PIN = lambda version: {"mode": "pinned", "version": version}   # noqa: E731
LATEST = {"mode": "latest"}


def canvas_of_l1(workflows_dir, ref):
    """L2 uses L1, both saved; the returned steps are L1's canvas after L2 is dragged into it."""
    write(workflows_dir, "L1", body(script=[step()]))
    write(workflows_dir, "L2", body(script=[step(), link("L1", ref=ref)]))
    return [step(), link("L2", ref=ref)]


@pytest.mark.parametrize("ref", [PIN(1), LATEST])
@pytest.mark.parametrize("saved", [True, False])
@pytest.mark.asyncio
async def test_running_the_canvas_of_a_looped_workflow_is_refused(api_workflows_dir, ref, saved):
    canvas = canvas_of_l1(api_workflows_dir, ref)
    if saved:  # what "Save anyway" does
        write(api_workflows_dir, "L1", body(script=canvas))
    async with AsyncClient(transport=ASGITransport(app=app), base_url="http://test") as ac:
        run = await ac.post("/api/queue/runs", json={"name": "loop", "canvas": "L1", "sequence": canvas})
        preview = await ac.post("/api/workflows/expand", json={"canvas": "L1", "sequence": canvas})
        stages = await ac.post("/api/queue/groups", json={
            "prefix": "L1", "stages": [{"name": "L2", "canvas": "L1", "sequence": [link("L2", ref=ref)]}]})

    for res in (run, preview, stages):
        assert res.status_code == 400, res.text
        assert "L1 -> L2 -> L1" in res.json()["error"]


def test_a_link_to_the_workflow_itself_is_still_a_whole_run(workflows_dir):
    """Cloud's "run this workflow" sends one link to it and no canvas: that is not a loop."""
    write(workflows_dir, "L1", body(script=[step()]))
    assert len(wf.expand_workflow_blocks([link("L1")], workflows_dir, "main")) == 1


def test_naming_the_canvas_changes_nothing_else(workflows_dir):
    """The paths a record and the preview group by do not gain the canvas's own name."""
    canvas = canvas_of_l1(workflows_dir, PIN(1))
    plain = wf.expand_workflow_blocks(canvas, workflows_dir, "main")
    named = wf.expand_workflow_blocks(canvas, workflows_dir, "main", canvas="something else")
    assert named == plain


@pytest.mark.parametrize("ref", [PIN(1), LATEST])
def test_the_canvas_is_told_of_a_loop_before_it_is_saved(workflows_dir, ref):
    canvas = canvas_of_l1(workflows_dir, ref)

    changes = wf.link_map(workflows_dir, "L1", body=body(script=canvas))["changes"]

    # Before anything else there is to say about the links (a link that follows the newest has also
    # taken a change here).
    first = changes[0]
    assert (first["kind"], first["name"], first["via"]) == ("loop", "L1", ["L2"])


def test_a_loop_further_down_is_told_with_its_path(workflows_dir):
    write(workflows_dir, "L1", body(script=canvas_of_l1(workflows_dir, PIN(1))))
    changes = wf.link_map(workflows_dir, "screen", body=body(script=[link("L1", ref=PIN(2))]))["changes"]
    loops = [c for c in changes if c["kind"] == "loop"]
    assert [(c["name"], c["via"]) for c in loops] == [("L1", ["L1", "L2"])]


def test_the_library_says_which_saved_workflow_loops(workflows_dir):
    """L1 as saved loops. L2 does not: the L1 it is pinned to is the one from before."""
    write(workflows_dir, "L1", body(script=canvas_of_l1(workflows_dir, PIN(1))))
    overview = wf.link_overview(workflows_dir)
    assert [c["kind"] for c in overview["L1"]["changes"]] == ["loop"]
    assert "loop" not in [c["kind"] for c in overview["L2"]["changes"]]
