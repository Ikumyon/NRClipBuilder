import assert from "node:assert/strict";
import test from "node:test";
import { continuousLineNetwork, lineLength } from "../src/line-profile.ts";

const distance = (a, b) => Math.hypot(b[0] - a[0], b[1] - a[1]);

test("the length follows all bends in a line", () => {
  const line = [
    [0, 0],
    [3, 0],
    [3, 4],
  ];
  assert.equal(lineLength(line, distance), 7);
});

test("adjoining bridge spans share a profile even with reversed geometry", async () => {
  const left = [
    [0, 0],
    [40, 0],
  ];
  const right = [
    [100, 0],
    [40, 0],
  ];
  const profile = continuousLineNetwork([left, right], distance);
  assert.deepEqual(profile.span(left).coordinates, [
    [0, 0],
    [40, 0],
    [100, 0],
  ]);
  assert.deepEqual(profile.span(right).coordinates, [
    [100, 0],
    [40, 0],
    [0, 0],
  ]);
  const sample = async ([x]) => {
    assert.ok(x === 0 || x === 100, "Sample only the two outer endpoints");
    return x === 0 ? 20 : 30;
  };
  const fromLeft = await profile(left, sample);
  const fromRight = await profile(right, sample);
  assert.equal(fromLeft(40), 24);
  assert.equal(fromRight(60), 24);
  assert.equal(fromLeft(20) - 5, 17);
});

test("a branching bridge cannot use an arbitrary continuation", async () => {
  const first = [
    [0, 0],
    [40, 0],
  ];
  const second = [
    [40, 0],
    [100, 0],
  ];
  const third = [
    [40, 0],
    [40, 80],
  ];
  const profile = continuousLineNetwork([first, second, third], distance);
  assert.throws(() => profile.span(first), /ambiguous_line/);
  await assert.rejects(
    profile(first, async () => 20),
    /ambiguous_line/,
  );
});
