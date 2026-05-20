// Chase-start startlist for a configured (eventClassId × relayLeg).
//
// Mirrors the SQL from TODO.md:
//
//   select concat(r.bibNumber,';;;',e.teamName,';',p.firstName,' ',p.familyName,';;', TIME(r.allocatedStartTime))
//   from results r
//   inner join raceclasses rc on rc.raceClassId = r.raceClassId
//   inner join persons p on p.personId = r.relayPersonId
//   inner join entries e on e.entryId = r.entryId
//   where rc.eventClassId = 2
//     and rc.relayLeg = 4
//     and r.allocatedStartTime < '2026-05-03 00:30:00'
//   order by r.allocatedStartTime;
//
// We:
//   - LEFT JOIN persons so a row whose runner is not yet seeded still appears
//     (per PLAN §6 — partial-runner rows render with "—", horn still fires).
//   - SELECT the full DATETIME (not TIME()) so the server can produce
//     `startTimeMs` for client-side countdown math.
//   - Use placeholders for eventClassId, relayLeg, cutoff.

export const QUERIES = {
  startlist: `
    SELECT
      r.bibNumber           AS bib,
      e.teamName            AS teamName,
      p.firstName           AS firstName,
      p.familyName          AS familyName,
      r.allocatedStartTime  AS allocatedStartTime
    FROM results r
    INNER JOIN raceclasses rc
      ON rc.raceClassId = r.raceClassId
    INNER JOIN entries e
      ON e.entryId = r.entryId
    LEFT JOIN persons p
      ON p.personId = r.relayPersonId
    WHERE rc.eventClassId = ?
      AND rc.relayLeg     = ?
      AND r.allocatedStartTime IS NOT NULL
      AND r.allocatedStartTime < ?
    ORDER BY r.allocatedStartTime ASC, r.bibNumber ASC
  `,
};
