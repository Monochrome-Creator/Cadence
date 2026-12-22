// In-memory provider. A test can hold one response across a local edit or sign-out.
export const isSupabaseConfigured = true;
export const cloud = { tasks: [], failedDeletes: new Set(), online: true };
export const refreshSession = async () => cloud.online;
export const ensureUserRow = async () => {};
export const pushCategories = ensureUserRow;
export const pushDailyPlan = ensureUserRow;
export const pushGoals = ensureUserRow;
export const pushMandala = ensureUserRow;
export const pushMemento = ensureUserRow;
export const pullCategories = async () => null;
export const pullDailyPlan = pullCategories;
export const pullGoals = pullCategories;
export const pullMandala = pullCategories;
export const pullMemento = pullCategories;
export async function pullTasks() {
  const snapshot = cloud.online ? structuredClone(cloud.tasks) : null;
  await cloud.beforeRead?.();
  return snapshot;
}
export async function pushTasks(tasks) {
  if (!cloud.online) return { ok: false, reason: "network" };
  await cloud.beforeWrite?.();
  for (const task of tasks) {
    cloud.tasks = cloud.tasks.filter((row) => row.id !== task.id);
    cloud.tasks.push(structuredClone(task));
  }
  return { ok: true };
}
export async function deleteTaskRemote(id) {
  if (cloud.failedDeletes.has(id)) return { ok: false, reason: "network" };
  cloud.tasks = cloud.tasks.filter((row) => row.id !== id);
  return { ok: true };
}
