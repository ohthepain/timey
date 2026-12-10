---
status: accepted
---

# Scope Factory credentials to the project

Factory runs alongside applications that may use the same services with different accounts. Factory credential names start with `FACTORY_` and identify their integration. The owning project's private environment supplies the credentials, and a deployment can override them for its explicitly bound project.

Settings show credential names and connection status. Credential changes go through the project's ignored `.env` or deployment secret manager. Factory translates names at the provider boundary and keeps GitHub Issues identity independent of the server's personal GitHub CLI login.

See the [credential setup and upgrade instructions](../agents/factory-ui.md#factory-credentials).
