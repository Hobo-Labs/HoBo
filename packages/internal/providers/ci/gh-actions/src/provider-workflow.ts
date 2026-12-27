export const providerWorkflow = `name: HoBo hosted CI
on:
  workflow_dispatch:
  push:
permissions: {}
jobs:
  route:
    runs-on: ubuntu-latest
    permissions:
      id-token: write
    outputs:
      runner: \${{ steps.hobo.outputs.runner }}
    steps:
      - id: hobo
        uses: actions/github-script@ed597411d8f924073f98dfc5c65a23a2325f34cd
        env:
          HOBO_ROUTE: 'RELAY_ORIGIN/ci/providers/route'
          PLATFORM: linux-x64
        with:
          script: |
            const url = new URL(process.env.HOBO_ROUTE)
            const token = await core.getIDToken(url.href)
            url.searchParams.set("platform", process.env.PLATFORM)
            for (const key of ["provider", "label", "vcpus", "memory-gb", "integration", "unknown"]) {
              const value = process.env["HOBO_" + key.toUpperCase().replace("-", "_")]
              if (value) url.searchParams.set(key, value)
            }
            const response = await fetch(url, {
              method: "POST",
              redirect: "error",
              headers: { authorization: "Bearer " + token },
              signal: AbortSignal.timeout(30000)
            })
            if (!response.ok) throw Error("HoBo routing failed (" + response.status + "). Check /ci/providers.")
            const { runner, probe } = await response.json()
            if (process.env.HOBO_UNKNOWN) {
              if (typeof probe !== "boolean" || (probe && process.env.HOBO_UNKNOWN !== "probe")) throw Error("HoBo machine request was not acknowledged")
              core.setOutput("probe", String(probe))
            }
            if (typeof runner !== "string" || !/^[a-z0-9=./_-]+$/.test(runner)) throw Error("Invalid HoBo runner")
            core.setOutput("runner", runner)
  build:
    needs: route
    runs-on: \${{ needs.route.outputs.runner }}
    steps:
      - run: echo "Running on a HoBo-selected provider"
`;
