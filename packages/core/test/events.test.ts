import { expect, spyOn, test } from "bun:test";
import { EventBus, type FanoutEvent } from "../src/events.ts";
import { newTaskId, TASK_ID_PATTERN } from "../src/ids.ts";

const ev = (seq: number): FanoutEvent => ({ seq, taskId: null, type: "t", payload: {}, ts: 0 });

test("bus delivers to all subscribers and supports unsubscribe", () => {
  const bus = new EventBus();
  const a: number[] = [];
  const b: number[] = [];
  const offA = bus.subscribe((e) => a.push(e.seq));
  bus.subscribe((e) => b.push(e.seq));
  bus.publish(ev(1));
  offA();
  bus.publish(ev(2));
  expect(a).toEqual([1]);
  expect(b).toEqual([1, 2]);
});

test("a throwing subscriber does not block the others", () => {
  const bus = new EventBus();
  const errSpy = spyOn(console, "error").mockImplementation(() => {});
  const got: number[] = [];
  bus.subscribe(() => {
    throw new Error("broken");
  });
  bus.subscribe((e) => got.push(e.seq));
  bus.publish(ev(7));
  expect(got).toEqual([7]);
  expect(errSpy).toHaveBeenCalled();
  errSpy.mockRestore();
});

test("task ids are fixed width, lowercase and time sortable", () => {
  const early = newTaskId(1_000, () => 0.99);
  const late = newTaskId(2_000, () => 0);
  expect(early).toMatch(TASK_ID_PATTERN);
  expect(late).toMatch(TASK_ID_PATTERN);
  expect(early < late).toBe(true);
});
