-- status_transitions.effects named HubSpot moves. With GHL the stage for each
-- step comes from lib/crm-sync.ts, so hubspot.deal.* is dropped, and
-- hubspot.note.<event> becomes crm.note.<event>: "write a note on the contact".

update status_transitions
set effects = array(
  select case when e like 'hubspot.note.%' then 'crm.note.' || substr(e, length('hubspot.note.') + 1) else e end
  from unnest(effects) with ordinality as t(e, i)
  where e not like 'hubspot.deal.%'
  order by i
)
where exists (select 1 from unnest(effects) as e where e like 'hubspot.%');
