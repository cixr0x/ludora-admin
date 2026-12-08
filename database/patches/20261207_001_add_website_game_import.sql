begin;

alter table public.items add column source_website_url text;

create unique index items_website_source_name_uidx
    on public.items (source_website_url, normalized_name)
    where source_website_url is not null;

-- Website credits may be for people without a BoardGameGeek record.
alter table public.contributors alter column bgg_id drop not null;

create unique index contributors_non_bgg_name_uidx
    on public.contributors (lower(btrim(name)))
    where bgg_id is null;

commit;
