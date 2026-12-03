import type { JsonResponseContract } from "./contracts.ts";

// A response-format directive by itself does not authorize replacing a workspace task.
export function suppliedJsonContract(prompt: string): JsonResponseContract | undefined {
  const directive =
    /(?:^|\n)\s*(?:return|respond with|output|entregue|responda com|retorne)\s+(?:(?:the|a|o|um|uma|final|apenas|only)\s+)*json\b([^\n.!?]{0,160})[.!?]?\s*(?:use only (?:the )?(?:supplied|provided) (?:data|input)|use (?:apenas|somente) os dados (?:fornecidos|informados))\b/iu.exec(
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
