export function tableStatusTone(status: string) {
  if (status === "done" || status === "completed") return "green";
  if (status === "active" || status === "in_progress") return "blue";
  if (status === "paused") return "amber";
  if (status === "blocked") return "red";
  return "";
}

export function tableProgressTone(progress: number, inactive = false) {
  if (inactive || progress <= 0) return "idle";
  return progress === 100 ? "done" : "active";
}
