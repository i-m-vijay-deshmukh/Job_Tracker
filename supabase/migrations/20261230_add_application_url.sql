-- Store the original job posting URL alongside each application.
alter table public.job_cards
  add column if not exists application_url text;
