# Search providers

This guide covers every search service discovery can use: what each one covers, when it runs, and what it needs. It also says how to add a new one.

The source of truth is `backend/src/services/discovery/providerRegistry.ts`. A test fails if a service is registered there but has no section here, or if a section leaves out a setting the service needs.

## How a run chooses services

With `PROVIDER_ROUTING_ENABLED` on, discovery decides what the request is about and searches the services registered for those kinds of request. Each kind is called a route:

| Route | Chosen when | Services, in order |
| --- | --- | --- |
| scientific | Literature reviews, or medical and scientific words in the request | OpenAlex, CORE, Crossref, PubMed Central, ClinicalTrials.gov, arXiv, DataCite, NIH RePORTER, NSF awards, then the web services |
| patent | The patent-gap objective, or patent words in the request | USPTO Open Data Portal (when `USPTO_API_KEY` is set), OpenAlex, then the web services |
| market | Opportunity reports, or business and market words in the request | Parallel, NSF awards, then the web services |
| code | Software and repository words in the request | The web services, plus one search limited to GitHub |
| default | None of the above | The web services, OpenAlex, CORE, Crossref, plus one search for official and primary records |

A request can match more than one route, and each route it matches adds its services. A challenge run (the three challenge report types, or the PolicyOne method) also adds every service marked for challenge runs (Brave today), plus one search for reports that don't fit the usual account. That search comes first among the extra searches, so a tight budget never drops it while another extra search runs.

"The web services" means whatever the server is set to with `SEARCH_PROVIDER`: `tavily` (the default), `brave`, `generic`, or `cascade` (all three, in that order).

A service whose key or address is not set sits out of the run. It is listed under `not_configured` in the run's `routing` record in `discovery_events`. Setting the key brings it in on the next run, with no code change.

A service that fails during a search does not stop the run. Each failure is recorded as a `provider_error` row. The row keeps the kind of error and the HTTP status, never the error message, because a message can contain a request address with a key in it.

A service that answers 402 (payment required) is left out of searches for six hours, and one that answers 429 (too many requests) for five minutes. The run writes a `provider_paused` row to `discovery_events` when a pause starts. When the time is up the next search asks the service again, so it comes back by itself once its account has credit. The pause is kept in the server's memory, so a restart asks the service once more.

From the third search round on, a planning model reads what has been found so far and writes the queries for what is still missing. It is told what each searched service covers, using the `covers` line from the registry, so a clear `covers` line produces better queries.

With `PROVIDER_ROUTING_ENABLED` off, discovery uses the web services plus the specialist mapping in `discoveryOrchestrator.ts`, as it did before slice 7, with one exception described next.

### Scholarly-only services

arXiv, PubMed Central, ClinicalTrials.gov, DataCite, NIH RePORTER and the USPTO Open Data Portal hold only research papers, clinical studies, research data, health research grants and patents. Each is marked `scholarlyOnly` in the registry. A scholarly-only service is searched only when the request is on a route that lists it, whether `PROVIDER_ROUTING_ENABLED` is on or off. A question about an election, a company or a law never reaches them, whichever specialists its plan schedules. When the specialist mapping would have added one and the request's routes do not list it, the run writes a `providers_held_back` row to `discovery_events`.

Mark a new service `scholarlyOnly` when everything it returns is a scholarly or patent record. OpenAlex and Crossref are not marked: they cover every field and the default route uses them.

### The relevance check

A search service returns something for almost any words, so a result is not taken on the service's word. Before anything is fetched, a model reads each result's title, address, source and excerpt against the research question and says whether it is about the same subject. Results that are not, and a company's own sales pages, are not ingested. Each batch is recorded as a `relevance_gate` row in `discovery_events`, listing what was left out and why. The same check runs again on stored documents that retrieval returns, because the corpus is shared between runs (`relevance_retrieval` rows).

The check is on unless `DISCOVERY_RELEVANCE_GATE_ENABLED` is set to `false`. That setting is for an emergency only.

## The services

### Tavily (`tavily`)

- **Covers:** general web search tuned for research. Each result comes with page text.
- **Used for:** every route, as a web service, when `SEARCH_PROVIDER` is `tavily` or `cascade`.
- **Needs:** `TAVILY_API_KEY` (https://app.tavily.com), sent as `Authorization: Bearer`. `TAVILY_BASE_URL` is optional.
- **Limits:** at most 20 results a request (https://docs.tavily.com/documentation/api-reference/endpoint/search). The run's overall source budget is a separate number.
- **Good at:** news, organisation pages, reports published on the web.
- **Not for:** finding scholarly records by DOI. The scholarly catalogues below do that better.

### Brave Search (`brave`)

- **Covers:** an independent general web index. Useful for pages other engines rank low.
- **Used for:** every route, as a web service, when `SEARCH_PROVIDER` is `brave` or `cascade`. Every challenge run also uses it when the key is set.
- **Needs:** `SEARCH_PROVIDER_API_KEY`, with `SEARCH_PROVIDER` set to `brave` or `cascade`. The same setting is the generic endpoint's optional key, so with `SEARCH_PROVIDER=generic` it is never treated as a Brave key.
- **Good at:** a second view of the web, and sensitive topics (such runs search it first).
- **Limits:** `count` 1 to 20, and a query of at most 600 characters and 75 words (https://api-dashboard.search.brave.com/api-reference/web/search).

### Generic web search endpoint (`generic`)

- **Covers:** any JSON web search service at a configured address, such as SearXNG, Serper or a service of our own. The service must return `results: [{ url, title, content or snippet, score }]`.
- **Used for:** every route, as a web service, when `SEARCH_PROVIDER` is `generic` or `cascade`.
- **Needs:** `SEARCH_PROVIDER_BASE_URL`. `SEARCH_PROVIDER_API_KEY` is optional.

### Parallel (`parallel`)

- **Covers:** business and market information: companies, products, pricing and demand.
- **Used for:** the market route, first.
- **Needs:** `PARALLEL_API_KEY` (https://platform.parallel.ai), sent as `x-api-key`. `PARALLEL_BASE_URL` is optional (default `https://api.parallel.ai/v1`).
- **Contract:** `POST /v1/search` with `objective`, `search_queries` and `advanced_settings.max_results`; results carry `excerpts` (https://docs.parallel.ai/api-reference/search-beta/search).
- **Not for:** scholarly or medical questions.

### OpenAlex (`openalex`)

- **Covers:** a catalogue of scholarly works in every field, with authors, venues and DOIs.
- **Used for:** the scientific route (first), the patent route (second) and the default route.
- **Needs:** nothing. Basic queries work without a key at 10 requests a second within a small daily budget. `OPENALEX_API_KEY` (free, https://openalex.org/settings/api) is optional and raises the rate and budget (https://help.openalex.org/api/authentication/). `OPENALEX_USER_AGENT` identifies us to the service.
- **Good at:** journal articles, with reference details the citation lock can use.

### Crossref (`crossref`)

- **Covers:** the registry of DOIs for journal articles, books and reports, with publisher records.
- **Used for:** the scientific and default routes.
- **Needs:** nothing. `CROSSREF_USER_AGENT` identifies us politely to the service.

### PubMed Central (`pmc`)

- **Covers:** full-text biomedical and life-science articles.
- **Used for:** the scientific route.
- **Needs:** nothing.

### ClinicalTrials.gov (`clinicaltrials`)

- **Covers:** registered clinical studies, with their design, status and posted results.
- **Used for:** the scientific route.
- **Needs:** nothing.

### arXiv (`arxiv`)

- **Covers:** preprints in physics, mathematics, computer science, quantitative biology and related fields.
- **Used for:** the scientific route, last before the web.
- **Needs:** nothing.
- **Note:** preprints are not established as peer reviewed. The source-ranking switch ranks them that way.

### USPTO Open Data Portal (`uspto`)

- **Covers:** United States patent applications and granted patents: titles, numbers, dates and status. It does not return abstracts or claims; a result is read from its page when it is ingested.
- **Used for:** the patent route, first, when configured.
- **Needs:** `USPTO_API_KEY`, a free key from a USPTO.gov account on the Open Data Portal (https://data.uspto.gov/apis/getting-started), sent as `X-API-KEY` to `GET https://api.uspto.gov/api/v1/patent/applications/search`. Without it patent requests use OpenAlex and the web services, and the provider reports itself not configured.
- **Retired:** the PatentsView API (`api.patentsview.org`) moved to the Open Data Portal (https://data.uspto.gov/support/transition-guide/patentsview) and now redirects to a web page. It is not called.

### CORE (`core`)

- **Covers:** open-access research papers, theses and reports gathered from university and subject repositories. Each result links to the full text where CORE holds it, so a report can draw on the paper itself and not only its abstract.
- **Used for:** the scientific route (second) and the default route.
- **Needs:** `CORE_API_KEY` (free, https://core.ac.uk/services/api), sent as `Authorization: Bearer`. Without a key the service refused after two or three requests when checked on 8 Dec 2026, which is fewer than one run sends, so without the key CORE is not configured.
- **Contract:** `GET https://api.core.ac.uk/v3/search/works/` with `q` and `limit`. The trailing slash is required. Results are in `results`, each with `downloadUrl`, `links`, `doi`, `authors` and `abstract`.
- **Good at:** full text of papers that other catalogues only list.

### DataCite (`datacite`)

- **Covers:** research datasets, software and preprints that carry a DOI, with who released them and when.
- **Used for:** the scientific route, after the paper catalogues.
- **Needs:** nothing.
- **Contract:** `GET https://api.datacite.org/dois` with `query` and `page[size]`. The adapter searches record titles and descriptions only, because a bare query also matches contributor affiliations and returned unrelated records first.
- **Not for:** anything that is not research output. It is scholarly-only.

### NIH RePORTER (`nih_reporter`)

- **Covers:** research projects funded by the United States National Institutes of Health: who was funded, for what, and by which institute.
- **Used for:** the scientific route.
- **Needs:** nothing.
- **Contract:** `POST https://api.reporter.nih.gov/v2/projects/search` with `criteria.advanced_text_search` (every word must appear in the title, terms or abstract), `limit` and `offset`. Results are in `results`.
- **Not for:** questions outside health and life science. It is scholarly-only.

### NSF awards (`nsf_awards`)

- **Covers:** grants made by the United States National Science Foundation, including small-business innovation awards: recipient, amount and project summary.
- **Used for:** the scientific route, and the market route (second), where an award shows who is being funded to build what.
- **Needs:** nothing.
- **Contract:** `GET https://api.nsf.gov/services/v1/awards.json` with `keyword` and `rpp` (at most 25). Awards are in `response.award`.

### Not search services

- **Scite** (`SCITE_API_KEY`) adds citation context and retraction status to scholarly sources that have already been found. It does not search, so it is not in the registry.
- **URL fetch** reads an address the plan already names. It is not routed.

## Adding a new service

1. **Write the adapter.** Create `backend/src/services/discovery/providers/<name>Search.ts`, implementing `SearchProvider` from `providers/searchProvider.ts`. Give `name` the same value as the registry key.
   - Return `SearchResultCandidate[]`, setting `provider` to the key.
   - When the key or address is missing: log a warning, call `query.onFailure?.(PROVIDER_NOT_CONFIGURED)`, and return `[]`.
   - When a request fails: log it, call `query.onFailure?.(err)`, and return `[]`. Never throw for an ordinary failure, because one failing service must not fail the run.
   - When the service gives reference details (authors, publisher, date, DOI, kind of work), put them on `bibliographic`, the way `crossrefSearch.ts` does.
2. **Add its settings** to `config.discovery` in `backend/src/config/index.ts`, and add the setting names (never values) to the discovery block of `README.md`.
3. **Register it** in `PROVIDER_REGISTRY`. Fill in `title`, a one-sentence `covers`, the routes it serves with a rank (lower runs earlier; the web services sit at `WEB_RANK`), `needs`, `isConfigured` and `build`. Mark `web: true` if it is a general web service. Mark `challengeRuns: true` if every challenge run should use it.
4. **Describe it here**, under "The services", with a heading in the form `### <title> (\`<key>\`)` and every setting it needs.
5. **Test it.** Add a test in `providers/__tests__/` that replaces the network and checks the results are mapped correctly. The test should also check that a failed request calls `onFailure` and returns `[]` (see `providerFailureReport.test.ts`). The registry tests then check that the service builds, and that this guide describes it.
6. **Set the key in production.** Until it is set, the service sits out of every run and shows as not configured.

A new route, meaning a new kind of request, needs a route name in `DiscoveryRoute`, words for it in `routesFor` (`providerRouting.ts`), its web rank in `WEB_RANK`, and a row in the table above.
