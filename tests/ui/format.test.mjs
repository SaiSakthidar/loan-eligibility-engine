// node --test tests/ui — the UI's logic lives in web/src/format.js (pure functions, no DOM needed).
import { test } from "node:test";
import assert from "node:assert/strict";
import { STATES, fmt, funnelBars, savings, seconds, stepStates } from "../../web/src/format.js";

test("numbers use Indian digit grouping and tolerate missing values", () => {
  assert.equal(fmt(872224), "8,72,224");
  assert.equal(fmt(160392), "1,60,392");
  assert.equal(fmt(null), "—");
  assert.equal(fmt(undefined), "—");
  assert.equal(seconds(30123), "30.1 s");
});

test("pipeline steps are done, current or todo, and a finished batch is all done", () => {
  assert.deepEqual(stepStates("ingested"), ["done", "done", "current", "todo", "todo", "todo"]);
  assert.deepEqual(stepStates("pending").slice(0, 2), ["current", "todo"]);
  assert.deepEqual(stepStates("notified"), STATES.map(() => "done"));
  assert.deepEqual(stepStates("failed"), STATES.map(() => "todo"));
});

test("funnel bars keep both 872,224 and 867 visible on a log scale", () => {
  const bars = funnelBars({ naive_pairs: 872224, class_pairs: 2312, mask_ops: 867 });
  assert.deepEqual(bars.map((b) => b.key), ["naive", "class", "mask"]);
  assert.equal(bars[0].text, "8,72,224");
  assert.ok(bars[0].pct > bars[1].pct && bars[1].pct > bars[2].pct, "bars must shrink down the funnel");
  assert.ok(bars.every((b) => b.pct >= 2 && b.pct <= 100));
  assert.deepEqual(funnelBars(null), []);
});

test("savings are claimed only when class pairs really are fewer than naive pairs", () => {
  assert.equal(savings({ naive_pairs: 872224, class_pairs: 2312 }), "99.73% fewer checks");
  assert.equal(savings({ naive_pairs: 8, class_pairs: 2312 }), null);
  assert.equal(savings(null), null);
});
