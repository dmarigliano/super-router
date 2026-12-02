export const reservedCases = {
  "net-paid": "fix",
  "late-parcels": "fix",
  "occupied-desks": "implement",
  "account-balances": "implement",
} as const;
export interface PromotionRow {
  caseId: string;
  category: string;
  round: number;
  arm: string;
  tokens: number;
  accepted: boolean;
  complete: boolean;
}
export function promotionGates(rows: readonly PromotionRow[]) {
  const arms = ["v08", "cli", "incumbent", "candidate"];
  const ids = new Set<string>();
  const valid = rows.every((r) => {
    const id = [r.caseId, r.round, r.arm].join("/");
    if (
      !Object.hasOwn(reservedCases, r.caseId) ||
      reservedCases[r.caseId as keyof typeof reservedCases] !== r.category ||
      ![1, 2].includes(r.round) ||
      !arms.includes(r.arm) ||
      ids.has(id) ||
      r.complete !== true ||
      !Number.isSafeInteger(r.tokens) ||
      r.tokens <= 0 ||
      typeof r.accepted !== "boolean"
    )
      return false;
    ids.add(id);
    return true;
  });
  const complete = valid && ids.size === Object.keys(reservedCases).length * 2 * arms.length;
  const metrics = arms.map((arm) => {
    const group = rows.filter((r) => r.arm === arm);
    const tokens = group.reduce((s, r) => s + r.tokens, 0),
      accepted = group.filter((r) => r.accepted).length;
    return {
      arm,
      tokens,
      accepted,
      tokensPerAccepted: accepted ? tokens / accepted : null,
      fix: group.filter((r) => r.category === "fix" && r.accepted).length,
      implement: group.filter((r) => r.category === "implement" && r.accepted).length,
    };
  });
  const c = metrics.find((m) => m.arm === "candidate");
  if (!c) throw new Error("Missing candidate arm in promotion protocol");
  const comparisons = metrics.slice(0, 3).map((ref) => ({
    arm: ref.arm,
    passed:
      complete &&
      ref.accepted > 0 &&
      c.accepted > 0 &&
      (ref.arm === "incumbent"
        ? c.tokens * ref.accepted < ref.tokens * c.accepted
        : 10 * c.tokens * ref.accepted <= 9 * ref.tokens * c.accepted),
    reduction:
      !complete || !c.accepted || !ref.accepted
        ? null
        : 1 - (c.tokens * ref.accepted) / (ref.tokens * c.accepted),
  }));
  const quality =
    complete && metrics.every((ref) => c.fix >= ref.fix && c.implement >= ref.implement);
  return {
    complete,
    metrics,
    comparisons,
    quality,
    passed: quality && comparisons.every((x) => x.passed),
  };
}
