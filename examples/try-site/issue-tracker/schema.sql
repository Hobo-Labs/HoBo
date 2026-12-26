create table public.issues (
  id bigint generated always as identity primary key,
  owner uuid not null default auth.uid() references auth.users on delete cascade,
  title text not null check (title = btrim(title) and char_length(title) between 1 and 200),
  status text not null default 'open' check (status in ('open', 'done')),
  attachment text check (char_length(attachment) between 1 and 200),
  attachment_path text,
  check ((attachment is null) = (attachment_path is null))
);

create index issues_owner on public.issues (owner);

alter table public.issues enable row level security;

revoke all on public.issues from anon, authenticated;
grant select, insert (title), update (title, status, attachment, attachment_path) on public.issues to authenticated;

create policy "Accounts read their own issues" on public.issues
  for select to authenticated using ((select auth.uid()) = owner);
create policy "Accounts add their own issues" on public.issues
  for insert to authenticated with check ((select auth.uid()) = owner);
create policy "Accounts change their own issues" on public.issues
  for update to authenticated using ((select auth.uid()) = owner) with check ((select auth.uid()) = owner);

alter publication supabase_realtime add table public.issues;

insert into storage.buckets (id, name, public, file_size_limit)
values ('attachments', 'attachments', false, 1048576);

create policy "Accounts read their own attachments" on storage.objects
  for select to authenticated
  using (bucket_id = 'attachments' and (storage.foldername(name))[1] = (select auth.uid())::text);
create policy "Accounts add their own attachments" on storage.objects
  for insert to authenticated
  with check (bucket_id = 'attachments' and (storage.foldername(name))[1] = (select auth.uid())::text);
create policy "Accounts delete their own attachments" on storage.objects
  for delete to authenticated
  using (bucket_id = 'attachments' and (storage.foldername(name))[1] = (select auth.uid())::text);
