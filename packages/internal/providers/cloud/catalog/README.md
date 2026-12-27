# HoBo cloud catalog

The catalog supplies storage provider families, cloud region jurisdictions, standard service connectivity profiles and broker connector definitions. Hosts can import the records they use and pass them to the corresponding HoBo contract.

## Test support

`@hobo/cloud-catalog/testing` exports `useProviderRegions()`, which runs each Vitest test inside `withRegionJurisdictions` with the AWS and GCP region tables this package owns. Packages whose tests place work in provider regions call it by package name.

The package `typecheck` covers every file under `test/`.
