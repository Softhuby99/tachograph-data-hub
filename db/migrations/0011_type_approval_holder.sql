-- v2.89: two holders, two fields.
--
-- certificate_holder was filled with two different things: in most records the
-- holder of the security (Common Criteria) certificate, in others the holder of
-- the type approval, in a few both in one text. From now on it means the holder
-- of the security certificate only (shown as "Security Certificate Holder"),
-- and the holder of the type approval gets its own column. The data itself is
-- not touched here: Tools -> Consistency proposes the values (from the JRC
-- listing and the security certificate), recorded in the change history.
ALTER TABLE public.tachograph_cards
  ADD COLUMN IF NOT EXISTS type_approval_holder text NOT NULL DEFAULT '';

COMMENT ON COLUMN public.tachograph_cards.type_approval_holder IS
  'Holder of the type approval: the manufacturer named in the approval certificate (item 3) / JRC listing';
COMMENT ON COLUMN public.tachograph_cards.certificate_holder IS
  'Holder (developer) of the security certificate (Common Criteria) named in the approval';

-- Proposals waiting for a decision that were read from an approval document
-- carry the document's "Name of manufacturer" as certificate_holder. That is
-- the type approval holder: move it to the new field before anyone approves it.
UPDATE public.jrc_update_proposals p
   SET changes = jsonb_set(
         p.changes,
         '{fields}',
         (SELECT jsonb_agg(
                   CASE WHEN f->>'field' = 'certificate_holder'
                        THEN f || jsonb_build_object('field', 'type_approval_holder',
                                                     'label', 'Type Approval Holder')
                        ELSE f END
                   ORDER BY ord)
            FROM jsonb_array_elements(p.changes->'fields') WITH ORDINALITY AS t(f, ord)))
 WHERE p.status = 'pending'
   AND jsonb_typeof(p.changes->'fields') = 'array'
   AND EXISTS (SELECT 1 FROM jsonb_array_elements(p.changes->'fields') AS e(f)
                WHERE e.f->>'field' = 'certificate_holder');
