# Public tax-rate snapshots

- `global-tax-rates.json`: TaxAtlas global tax rates, snapshot dated 2026-12-01. The checkout uses each country’s standard VAT/GST/sales-tax rate when present. Dataset license: CC BY 4.0. Attribute: [TaxAtlas.io](https://taxatlas.io).
- `us-sales-tax-states.json` and `us-sales-tax-jurisdictions.json`: TaxLocus open US sales-tax dataset, snapshot dated 2026-12-12. The reduced jurisdiction file keeps current county, parish, and borough general sales rates. Dataset license: CC BY 4.0. Attribute: [TaxLocus](https://github.com/Ringzero787/taxlocus-data).

These are static snapshots. Country rates are standard rates and do not account for product exemptions or reduced categories. US county rates are only applied when the checkout county matches a county in the snapshot; city and special-district rates are not resolved. Country, state, county, registration, and product rules should be confirmed before collection. A live address-level tax provider is still needed for complete calculations and automatic updates.
