import { clock } from "./accounts";

const APOSTROPHE = "['’]";

/** The start of each vendor's own notice that an account has run out. Ordinary prose rarely starts so. */
const LIMITS = [
  new RegExp(
    `^You${APOSTROPHE}ve (?:hit|reached) your (?:[\\w-]+ ){0,3}(?:limit|budget|shared budget)(?=\\s*(?:·|\\.|for\\b|$))`,
    "i",
  ),
  /^Claude AI usage limit reached\|\d{9,}/,
  new RegExp(`^You${APOSTROPHE}re out of (?:usage|credits|extra usage|usage credits)\\b`, "i"),
  /^The usage limit has been reached\b/i,
  /"type"\s*:\s*"usage_limit_reached"/,
  /^Your (?:workspace|org) is out of (?:credits|usage)\b/i,
  /^You hit your spend cap\b/i,
  /^(?:⚠\ufe0f?\s*)?(?:(?:RESOURCE_EXHAUSTED \(code 429\)|error):\s*)?(?:(?:individual|third-party) quota reached|5-hour (?:third-party )?usage limit reached|you have exhausted your quota on this model|your ai credits balance is too low to continue|the quota has been exceeded)/i,
];

/** Grok's notices aren't known, so its errors, and only its errors, are read more loosely. */
const LOOSE =
  /\b(?:usage limit|spend(?:ing)? limit|quota (?:exceeded|reached)|out of (?:credits|usage)|limit reached)\b/i;

export interface Limit {
  message: string;
  resetsAt: number | null;
}

export function findLimit(text: string, options: { loose?: boolean; now?: number } = {}): Limit | null {
  const line =
    text
      .trim()
      .split("\n")[0]
      ?.replace(/^(?:API )?Error:\s*/i, "") ?? "";
  if (!LIMITS.some((pattern) => pattern.test(line)) && !(options.loose && LOOSE.test(line))) return null;
  return { message: line.slice(0, 300), resetsAt: resetTime(line, options.now ?? Date.now()) };
}

function resetTime(line: string, now: number): number | null {
  const epoch = /\|(\d{9,})/.exec(line)?.[1];
  if (epoch) return Number(epoch) * 1000;
  const duration = /\b(?:resets|try again) in ((?:\d+\s*[dhms]\w*\s*)+)/i.exec(line)?.[1];
  if (!duration) return null;
  const units: Record<string, number> = { d: 86_400, h: 3_600, m: 60, s: 1 };
  let seconds = 0;
  for (const [, count, unit] of duration.matchAll(/(\d+)\s*([dhms])/gi)) {
    seconds += Number(count) * (units[(unit as string).toLowerCase()] ?? 0);
  }
  return seconds > 0 ? now + seconds * 1000 : null;
}

export function describeLimit(account: string, message: string, resetsAt: number | null): string {
  const reset = resetsAt ? ` It resets at ${clock(resetsAt)}.` : "";
  return `${account} reached a limit: ${message.replace(/\.$/, "")}.${reset}`;
}
