# Share a design for review

In **Design**, choose a saved version and optionally a second version to compare.
Open **Share for review**, set the lifetime in minutes (1 to 10,080), then choose
**Share selected versions**. Open the link to check what the recipient will see.
Anyone with the complete link can use it, so share it privately.

The review server builds an approximation from the selected versions. It uses
sample text and records, selected layout and color settings, supported geometry,
and simulated actions. It omits captures, custom labels, code, conversations
and issue controls. Versions that differ only in private text can look identical.

Use **Try** to interact. Switch to **Select element** or **Draw box** to annotate
the current alternative. Enter a comment or mark a preference, then choose
**Send feedback**. The operator can read responses under **Share for review**
and choose **Revoke link**. Expiry and revocation deny further requests immediately.
Open tabs poll every three seconds. A recipient can keep a copy of anything already
displayed. Factory keeps links and feedback in memory until restart.

## Provide a remote link

By default, the review server listens on a random loopback port. Those links
work only on the Factory machine. For remote review, configure a dedicated HTTPS
origin for one project. Set both variables before starting Factory.

- Set `FACTORY_REVIEW_PORT` to an unused fixed loopback port, for example `8712`.
- Set `FACTORY_REVIEW_ORIGIN` to the HTTPS origin, for example `https://reviews.example.org`, without a trailing slash.

Route only this origin to the review port on `127.0.0.1`. Forward the
`Authorization` header and disable logging of headers and bodies. Keep the
operator server and project app on separate origins. The listener starts when
an operator creates the first link. A review link carries its secret after
`#`. Keep it out of screenshots and logs.
