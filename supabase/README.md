# Listing details importer

The Properties form calls the authenticated `listing-import` Edge Function when a Zoopla or Rightmove URL is entered. The function only fetches HTTPS URLs on those two domains (including redirects), and extracts publicly available JSON-LD and page metadata. It does not bypass login pages, bot checks, or access restrictions; some listings may need manual entry.

Deploy it to the Supabase project already configured in `index-2.html`:

```sh
supabase login
supabase link --project-ref hocgtabtkzgnidaswyoq
supabase functions deploy listing-import
```

The function is configured to require a valid Supabase user JWT. Deployment requires an account with permission to deploy functions to that project.
