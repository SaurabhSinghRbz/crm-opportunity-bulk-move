/**
 * The status a deal takes in stage `stage`: closed stages impose their outcome, any other stage keeps the current
 * status unless that was won/lost (leaving a closed stage reopens the deal). The stages FK enforces the same rule.
 */
export const statusIn = (stage: string, ws: string, current: string) => `
  CASE (SELECT outcome FROM stages WHERE id = ${stage} AND workspace_id = ${ws})
    WHEN 'won' THEN 'won'::opp_status
    WHEN 'lost' THEN 'lost'::opp_status
    ELSE CASE WHEN ${current} IN ('won', 'lost') THEN 'open'::opp_status ELSE ${current} END
  END`;
