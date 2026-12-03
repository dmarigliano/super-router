import type { JsonResponseContract, TaskSpec } from "./contracts.ts";

// A response-format directive by itself does not authorize replacing a workspace task.
export function suppliedJsonContract(prompt: string): JsonResponseContract | undefined {
  const directive =
    /(?:^|\n)[^\S\n]*(?:return|respond with|output|entregue|responda com|retorne)\s+(?:(?:the|a|o|um|uma|final|apenas|only)\s+)*json\b([^\n.!?]{0,160})[.!?]?\s*(?:use only (?:the )?(?:supplied|provided) (?:data|input)|use (?:apenas|somente) os dados (?:fornecidos|informados))\b/iu.exec(
      prompt,
    );
  if (!directive) return;
  const suffix = directive[1] ?? "";
  const tag = /<([a-z][a-z0-9_-]{0,40})>/iu.exec(suffix)?.[1];
  if (tag && !suffix.includes(`</${tag}>`)) return;
  return tag ? { tag } : {};
}

export function matchesJsonContract(output: string, contract: JsonResponseContract): boolean {
  let body = output.trim();
  if (contract.tag) {
    const start = `<${contract.tag}>`,
      end = `</${contract.tag}>`;
    if (!body.startsWith(start) || !body.endsWith(end)) return false;
    body = body.slice(start.length, -end.length);
  }
  try {
    JSON.parse(body);
    return true;
  } catch {
    return false;
  }
}

/** The task must be satisfiable from a single, read-only response. */
export function canAnswerFromInput(task: TaskSpec): boolean {
  return Boolean(
    task.suppliedJson &&
      !task.requiresHumanApproval &&
      (task.riskLevel === "low" || task.riskLevel === "medium") &&
      task.qualityFloor < 0.92 &&
      (task.intentSequence?.length ?? 1) === 1 &&
      ["research", "review", "design"].includes(task.intent),
  );
}

/** Repair only presentation around one complete JSON value. Preserve its bytes and precision. */
export function normalizeJsonResponse(
  output: string,
  contract: JsonResponseContract,
): string | undefined {
  if (matchesJsonContract(output, contract)) return output.trim();
  const unfence = (s: string) =>
    /^```(?:json)?[^\S\r\n]*\r?\n([\s\S]*?)\r?\n```$/iu.exec(s)?.[1]?.trim() ?? s;
  let body = unfence(output.trim());
  if (contract.tag) {
    const start = `<${contract.tag}>`,
      end = `</${contract.tag}>`;
    if (body.startsWith(start) && body.endsWith(end)) {
      body = unfence(body.slice(start.length, -end.length).trim());
    }
    body = start + body + end;
  }
  return matchesJsonContract(body, contract) ? body : undefined;
}
