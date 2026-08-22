// Chase-start startlist for a configured (eventClassId × relayLeg).
//
// LEFT JOIN persons keeps teams whose runner is not seeded yet. The full
// DATETIME is selected so the server can produce startTimeMs for the client.
// Values are supplied through placeholders by mysql2.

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
} as const;
