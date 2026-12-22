import { format, isValid, parseISO } from "date-fns";
import type { Recurrence } from "@/store/use-prod-store";

export const RECURRENCE_LABELS: Record<Recurrence, string> = {
  none: "No repeat",
  daily: "Daily",
  weekly: "Weekly",
  monthly: "Monthly",
  quarterly: "Quarterly",
};

/** Legacy deadlines may contain surrounding text. Keep the local calendar day. */
export function deadlineIso(deadline: string | undefined): string {
  const day = deadline?.match(/\d{4}-\d{2}-\d{2}/)?.[0];
  return day && isValid(parseISO(day)) ? day : "";
}

export function formatDeadline(deadline: string, pattern = "dd MMM yyyy"): string {
  const day = deadlineIso(deadline);
  return day ? format(parseISO(day), pattern) : "";
}
