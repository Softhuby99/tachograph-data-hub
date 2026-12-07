import { createServerFn } from "@tanstack/react-start";
import { adminAuth } from "@/lib/auth";
import {
  getAllCards,
  getAllOverrides,
  getOverridePatch,
  saveOverride,
  deleteOverride,
  insertCard,
  getCardById,
  getCardHistory,
  deleteCardHistory,
  deleteAllCardHistory,
  getHistoryStats,
  insertFieldHistory,
  uuidOrNull,
  applyCardEdit,
  EDITABLE_FIELDS,
} from "@/lib/db.server";
import { flagEmoji, normalizeCountry } from "@/lib/country-flag";
import { emitEvent, logActionFailure, requireAdmin } from "@/lib/events.server";

// Shared, database-backed manual edits of card fields.
// The original row in tachograph_cards stays untouched; the patch is merged on read.

// ---- reads (public; no auth) ---------------------------------------------

type CardData = Record<string, string | number | null>;
type OverrideData = { card_id: string; patch: Record<string, string> };

export const getCards = createServerFn({ method: "GET" }).handler(async () => {
  return (await getAllCards()) as CardData[];
});

export const getOverrides = createServerFn({ method: "GET" }).handler(async () => {
  return (await getAllOverrides()) as OverrideData[];
});

/** Change history of one card, newest first. Readable without auth, like the data. */
export const getCardChangeHistory = createServerFn({ method: "GET" })
  .inputValidator((data: { cardId: string }) => ({ cardId: String(data?.cardId ?? "") }))
  .handler(async ({ data }) => {
    if (!data.cardId) return [];
    return await getCardHistory(data.cardId);
  });

// ---- writes (optional auth) ---------------------------------------------

/**
 * v2.77: deletes the change history of one record (admin). The data is not
 * touched. The operations log keeps one line saying that it happened.
 */
export const clearCardChangeHistory = createServerFn({ method: "POST" })
  .middleware([adminAuth])
  .inputValidator((data: { cardId: string }) => ({ cardId: String(data?.cardId ?? "") }))
  .handler(async ({ data }) =>
    logActionFailure("Delete change history", { cardId: data.cardId }, async () => {
      if (!uuidOrNull(data.cardId)) throw new Error("Unknown record");
      const removed = await deleteCardHistory(data.cardId);
      if (removed > 0) {
        await emitEvent({
          level: "INFO",
          category: "action",
          code: "action.history.cleared",
          status: "success",
          trigger: "manual",
          cardId: data.cardId,
          message: `Change history of a record deleted (${removed} entr${removed === 1 ? "y" : "ies"})`,
          details: { removed },
        });
      }
      return { ok: true, removed };
    }),
  );

function stringMap(v: unknown, allowed: Set<string>): Record<string, string> {
  const out: Record<string, string> = {};
  if (!v || typeof v !== "object") return out;
  for (const [k, val] of Object.entries(v as Record<string, unknown>)) {
    if (allowed.has(k)) out[k] = String(val ?? "").slice(0, 20000);
  }
  return out;
}

export const saveCardOverride = createServerFn({ method: "POST" })
  .middleware([adminAuth])
  .inputValidator(
    (data: {
      cardId: string;
      patch?: Record<string, string>;
      changes?: Record<string, string>;
      expected?: Record<string, string>;
    }) => ({
      cardId: String(data?.cardId ?? ""),
      patch: stringMap(data?.patch, EDITABLE_FIELDS),
      // v2.54 (code review 18/20): only the fields the editor changed, plus
      // what they saw when they started; unknown fields are dropped.
      changes: data?.changes ? stringMap(data.changes, EDITABLE_FIELDS) : null,
      expected: stringMap(data?.expected, EDITABLE_FIELDS),
    }),
  )
  .handler(async ({ data, context }) =>
    logActionFailure(
      "Save card edit",
      {
        cardId: data.cardId,
        details: { fields: Object.keys(data.changes ?? data.patch) },
      },
      async () => {
        if (!data.cardId) throw new Error("Missing card id");
        if (data.changes) {
          return await applyCardEdit(
            data.cardId,
            data.changes,
            data.expected,
            context?.userId ?? null,
            (apply) => {
              // Editing the country also moves the flag (see the note below).
              if (typeof apply["country"] === "string") {
                apply["country"] = normalizeCountry(apply["country"]);
                apply["country_flag"] = flagEmoji(apply["country"]);
              }
            },
          );
        }

        const existing = await getOverridePatch(data.cardId);
        const merged = { ...(existing ?? {}), ...data.patch };

        // Editing the country must also move the flag. Without this the override
        // changes the country while the card row keeps its old country_flag, and
        // the record shows the previous country's flag whenever the ISO lookup
        // misses (e.g. on a value with trailing whitespace).
        if (typeof merged["country"] === "string") {
          merged["country"] = normalizeCountry(merged["country"]);
          merged["country_flag"] = flagEmoji(merged["country"]);
        }

        // Record what actually changed, before the write. The value a reader saw
        // before is base row + previous override, so that is what "old" means.
        const base = await getCardById(data.cardId);
        const before = { ...(base ?? {}), ...(existing ?? {}) } as Record<string, unknown>;
        const history = Object.keys(merged)
          .filter((field) => String(before[field] ?? "") !== String(merged[field] ?? ""))
          .map((field) => ({
            card_id: data.cardId,
            field,
            old_value: String(before[field] ?? ""),
            new_value: String(merged[field] ?? ""),
            origin: "manual",
            changed_by: context?.userId ?? null,
          }));

        if (Object.keys(merged).length === 0) {
          await deleteOverride(data.cardId);
          return { ok: true, cleared: true };
        }
        await saveOverride(data.cardId, merged, context?.userId ?? null);
        await insertFieldHistory(history);
        return { ok: true, cleared: false };
      },
    ),
  );

export const resetCardOverride = createServerFn({ method: "POST" })
  .middleware([adminAuth])
  .inputValidator((data: { cardId: string }) => ({ cardId: String(data?.cardId ?? "") }))
  .handler(async ({ data, context }) =>
    logActionFailure("Reset card edits", { cardId: data.cardId }, async () => {
      // Removing the manual edits is itself a change worth recording: the fields
      // fall back to the base row, and without an entry the history would show
      // an edit that silently disappeared again.
      const existing = await getOverridePatch(data.cardId);
      const base = await getCardById(data.cardId);
      const history = Object.entries(existing ?? {})
        .filter(([field, value]) => String(value ?? "") !== String(base?.[field] ?? ""))
        .map(([field, value]) => ({
          card_id: data.cardId,
          field,
          old_value: String(value ?? ""),
          new_value: String(base?.[field] ?? ""),
          origin: "reset",
          source_label: "Manual edits removed",
          changed_by: context?.userId ?? null,
        }));

      await deleteOverride(data.cardId);
      await insertFieldHistory(history);
      return { ok: true };
    }),
  );

/** v2.83: size of the change history (Tools → Data & Export). Admin only. */
export const getChangeHistoryStats = createServerFn({ method: "POST" }).handler(async () => {
  await requireAdmin("read change history size");
  return await getHistoryStats();
});

/**
 * v2.83: deletes the change history of ALL records. The caller has to send the
 * number of entries it was shown: if the history grew in the meantime the
 * server refuses, so nobody deletes more than they confirmed.
 */
export const clearAllChangeHistory = createServerFn({ method: "POST" })
  .middleware([adminAuth])
  .inputValidator((data: { expectedEntries: number }) => ({
    expectedEntries: Math.trunc(Number(data?.expectedEntries ?? -1)),
  }))
  .handler(async ({ data }) =>
    logActionFailure("Delete all change history", {}, async () => {
      const before = await getHistoryStats();
      if (before.entries !== data.expectedEntries) {
        throw new Error(
          `The change history changed in the meantime (${before.entries} entries now). Reload and confirm again.`,
        );
      }
      const removed = await deleteAllCardHistory();
      await emitEvent({
        level: "WARN",
        category: "action",
        code: "action.history.cleared_all",
        status: "success",
        trigger: "manual",
        message: `Change history of all records deleted (${removed} entries, ${before.records} records)`,
        details: { removed, records: before.records },
      });
      return { ok: true, removed, records: before.records };
    }),
  );

// ---- CSV import ----------------------------------------------------------

const DB_COLUMNS = [
  "country",
  "country_flag",
  "device_type",
  "generation",
  "application",
  "current_manufacturer",
  "current_manufacturer_normalized",
  "chip_platform_vendor",
  "security_certificate",
  "chip_certificate",
  "certificate_issued_date",
  "certificate_expiry_date",
  "type_approval_number",
  "certified_security_platform",
  "certificate_holder",
  "type_approval_holder",
  "date_status",
  "issued_by_authority",
  "jrc_interoperability_status",
  "functional_certificate_lab",
  "security_certificate_lab",
  "tachograph_application_os",
  "distinction_from_manufacturer",
  "jrc_certificate_source",
  "primary_source",
  "latest_tender",
  "winner_contractor",
  "procurement_status",
  "procurement_scope",
  "tender_source",
  "verification_note",
  "data_reference_date",
];
const DATE_COLUMNS = new Set([
  "certificate_issued_date",
  "certificate_expiry_date",
  "data_reference_date",
]);

const matchKey = (r: Record<string, unknown>) =>
  // The device type belongs in the key: a vehicle unit and a card can carry the
  // same country, approval number and generation without being the same record.
  [r["country"], r["type_approval_number"], r["generation"], r["device_type"] || "Card"]
    .map((v) =>
      String(v ?? "")
        .trim()
        .toLowerCase(),
    )
    .join("|");

/**
 * Imports rows coming from a CSV file. Existing rows (matched by id, or by
 * country + type approval number + generation + device type) are updated through the shared
 * override table; unknown rows are inserted as new cards.
 */
export const importCards = createServerFn({ method: "POST" })
  .middleware([adminAuth])
  .inputValidator((data: { rows: Record<string, string>[] }) => ({
    rows: Array.isArray(data?.rows) ? data.rows : [],
  }))
  .handler(async ({ data, context }) =>
    logActionFailure("CSV import", { details: { rows: data.rows.length } }, async () => {
      const started = Date.now();
      const cards = (await getAllCards()) as Record<string, unknown>[];
      const byId = new Map(cards.map((c) => [String(c["id"]), c]));
      const byKey = new Map(cards.map((c) => [matchKey(c), c]));
      const overrides = await getAllOverrides();
      const patchById = new Map(
        overrides.map((o) => [o.card_id, (o.patch ?? {}) as Record<string, string>]),
      );

      let updated = 0;
      let created = 0;
      let unchanged = 0;
      const errors: string[] = [];

      for (const [index, raw] of data.rows.entries()) {
        try {
          const row: Record<string, string> = {};
          for (const [k, v] of Object.entries(raw)) {
            const value = String(v ?? "").trim();
            if (k === "id" || value === "") continue;
            row[k] = value;
          }
          const target =
            (raw["id"] && byId.get(String(raw["id"]).trim())) || byKey.get(matchKey(raw));

          if (target) {
            const id = String(target["id"]);
            const current = { ...target, ...(patchById.get(id) ?? {}) };
            const patch: Record<string, string> = {};
            for (const [k, v] of Object.entries(row)) {
              if (String(current[k] ?? "") !== v) patch[k] = v;
            }
            if (Object.keys(patch).length === 0) {
              unchanged++;
              continue;
            }
            const merged = { ...(patchById.get(id) ?? {}), ...patch };
            await saveOverride(id, merged, context?.userId ?? null);
            await insertFieldHistory(
              Object.entries(patch).map(([field, value]) => ({
                card_id: id,
                field,
                old_value: String(current[field] ?? ""),
                new_value: value,
                origin: "csv_import",
                source_label: `CSV row ${index + 1}`,
                changed_by: context?.userId ?? null,
              })),
            );
            patchById.set(id, merged);
            updated++;
          } else {
            const insert: Record<string, unknown> = {};
            for (const col of DB_COLUMNS) {
              if (row[col] != null) insert[col] = row[col];
            }
            for (const col of DATE_COLUMNS) {
              const v = String(insert[col] ?? "");
              if (!/^\d{4}-\d{2}-\d{2}$/.test(v)) delete insert[col];
            }
            if (!insert["country"]) {
              errors.push(`Row ${index + 2}: no country — skipped.`);
              continue;
            }
            // Keep the id the file carries. Exports from another instance of this
            // app bring their own ids; dropping them meant a re-import could only
            // match on country + type approval + generation, so the two databases
            // drifted apart with every round trip. We only get here when no card
            // with that id exists, so it cannot collide.
            const csvId = uuidOrNull(raw["id"]);
            if (csvId) insert["id"] = csvId;
            const newId = await insertCard(insert);
            // Register the new card in the lookup maps. They are built once
            // before the loop, so without this a file containing two rows with
            // the same country + type approval + generation inserted both, and
            // a second import of the same file kept adding copies instead of
            // matching what the first run had created.
            if (newId) {
              const stored = { ...insert, id: newId };
              byId.set(newId, stored);
              byKey.set(matchKey(stored), stored);
            }
            created++;
          }
        } catch (e) {
          errors.push(`Row ${index + 2}: ${(e as Error).message}`);
        }
      }

      // v2.52: one summary entry per import (row errors listed, capped).
      await emitEvent({
        level: errors.length ? "WARN" : "INFO",
        category: "action",
        code: "action.import.completed",
        status: errors.length ? "partial" : "success",
        trigger: "manual",
        actor: "local-admin",
        durationMs: Date.now() - started,
        message:
          `CSV import: ${data.rows.length} row(s) — ${created} new, ${updated} updated, ` +
          `${unchanged} unchanged, ${errors.length} with errors`,
        details: {
          rows: data.rows.length,
          created,
          updated,
          unchanged,
          errors: errors.slice(0, 20),
        },
      });
      return { updated, created, unchanged, errors };
    }),
  );
