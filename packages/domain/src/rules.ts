export type RuleConfig = {
  comparator: 'GT' | 'LT';
  threshold: number;
  clearThreshold: number;
  triggerCount: number;
  clearCount: number;
};

type Streak = { breach: number; clear: number; firstBreachAt: Date | null };

export function evaluateThreshold(
  rule: RuleConfig,
  streak: Streak,
  value: number | undefined,
  observedAt: Date,
  active: boolean,
  reset = false,
): Streak & { trigger: boolean; recover: boolean; breached: boolean } {
  const breached = value !== undefined && (rule.comparator === 'GT' ? value > rule.threshold : value < rule.threshold);
  const recovered = value !== undefined && (rule.comparator === 'GT' ? value <= rule.clearThreshold : value >= rule.clearThreshold);
  const breach = !active && breached ? (reset ? 0 : streak.breach) + 1 : 0;
  const clear = active && recovered ? (reset ? 0 : streak.clear) + 1 : 0;
  return {
    breach,
    clear,
    firstBreachAt: breach ? (reset ? null : streak.firstBreachAt) ?? observedAt : null,
    trigger: breach >= rule.triggerCount,
    recover: clear >= rule.clearCount,
    breached,
  };
}
