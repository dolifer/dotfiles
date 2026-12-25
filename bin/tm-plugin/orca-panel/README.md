# tm stats — Orca sidebar panel

Progress and step times of the 10 most recently saved open tm tasks. The agent column is the planned route. Read-only: it runs `tm list --json` and `tm stats <id> --json`,
so it needs a `tm` that has `stats` (`tm update`).

    orca plugin test bin/tm-plugin/orca-panel
    orca plugin install bin/tm-plugin/orca-panel   # prints the access it asks for; approve with --approve <fingerprint>
