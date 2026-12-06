const TIME_WIDTH = 9;
const RAND_WIDTH = 4;

/**
 * Short, lowercase, lexically sortable by creation time: 9 base36 chars of epoch
 * milliseconds followed by 4 random base36 chars. Safe in branch and directory names.
 */
export function newTaskId(now: number = Date.now(), random: () => number = Math.random): string {
  const time = now.toString(36).padStart(TIME_WIDTH, "0");
  let rand = "";
  for (let i = 0; i < RAND_WIDTH; i++) rand += Math.floor(random() * 36).toString(36);
  return time + rand;
}

export const TASK_ID_PATTERN = /^[0-9a-z]{13}$/;
