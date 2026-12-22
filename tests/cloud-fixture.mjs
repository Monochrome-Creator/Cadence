// Synthetic remote shared by the two store instances in the integration test.
export const isSupabaseConfigured = true;
export const remote = { tasks: [], online: false, writes: 0 };
export const refreshSession = async () => remote.online;
export const ensureUserRow = async () => {};
export const pushCategories = ensureUserRow, pushGoals = ensureUserRow, pushMandala = ensureUserRow,
  pushMemento = ensureUserRow, pushDailyPlan = ensureUserRow, deleteTaskRemote = ensureUserRow;
export const pullCategories = async () => null;
export const pullDailyPlan = pullCategories, pullGoals = pullCategories, pullMandala = pullCategories,
  pullMemento = pullCategories;
export const pullTasks = async () => {
  const result = remote.online ? structuredClone(remote.tasks) : null;
  if (remote.hold) await remote.hold();
  return result;
};
export async function pushTasks(tasks) {
  if (!remote.online) return { ok: false, reason: "network" };
  remote.writes++;
  for (const task of tasks) {
    remote.tasks = [...remote.tasks.filter((row) => row.id !== task.id), structuredClone(task)];
  }
  return { ok: true };
}
