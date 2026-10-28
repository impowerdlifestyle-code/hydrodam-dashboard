-- GHL replaces HubSpot as the CRM.
--
-- A client row links to its GHL contact the way it used to link to its HubSpot
-- contact, and a promoted request remembers the HydroDam Sales opportunity it
-- came from. The hubspot_* columns stay as history; nothing writes them now.
-- scripts/backfill-ghl-ids.mjs fills ghl_contact_id for clients that were
-- promoted from HubSpot, using the migration ledger.

alter table clients add column if not exists ghl_contact_id text;
create unique index if not exists clients_ghl_uk on clients (company_id, ghl_contact_id)
  where ghl_contact_id is not null;

alter table requests add column if not exists ghl_opportunity_id text;
create index if not exists requests_ghl_opportunity_idx on requests (ghl_opportunity_id)
  where ghl_opportunity_id is not null;
