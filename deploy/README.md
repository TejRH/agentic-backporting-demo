# Hosting the demo

Two ways to get this in front of your manager. Read the trade-offs before
picking.

---

## Option A — send a recording plus the pull requests (recommended)

The demo is stateful and interactive: running it consumes API credit, opens a
real pull request, and leaves the component patched until someone clicks Reset.
That is fine for one viewer and awkward for several.

What to send:

1. **A 3–4 minute screen recording.** On macOS: Cmd+Shift+5, record the window,
   run the pipeline once on the drifted scenario, once on No drift, and once
   with a fault injected. Narrate the verify flip and the gate rejecting.
2. **The two pull request links** — one green (agent, verified), one red
   (human-authored, plausible, caught by the exploit). These are the artifacts
   that survive without a running server.
3. **The repository**, so they can run it themselves in three commands.

No infrastructure, nothing to expire, nothing to leak.

---

## Option B — host it on the RHDP AWS sandbox

Understand three things first.

**The sandbox expires.** RHDP environments have auto-stop and auto-destroy
timers. Any URL you send will stop working, usually within a day or two. Check
the timers on your service page and tell your manager when it dies.

**Anyone with the URL can act on your behalf.** Clicking Approve opens a real
pull request on your GitHub repo and spends your Anthropic credit. The setup
script therefore puts the whole site behind HTTP basic auth. Do not remove it.

**The app executes model-generated code by design.** That is the point of the
verification gate — it loads a candidate patch and runs it. On a server, keep
it behind the password, keep it on a throwaway sandbox host, and put nothing
else on that box.

### Steps

**1. Provision a fresh sandbox.** If you have pasted the credentials of your
current one anywhere, delete it from My Services and request a new one first.

**2. Launch an instance.** In the AWS console (link and credentials on your
RHDP service page):

- EC2 → Launch instance
- AMI: **Amazon Linux 2023**
- Type: **t3.small**
- Key pair: create one and download the `.pem`
- Security group: allow inbound **22** (your IP only), **80**, **443**
- Launch, then allocate an **Elastic IP** and associate it

**3. Point a hostname at it.** Route53 → Hosted zones → your
`sandbox582.opentlc.com` zone → Create record:

- Name: `demo`
- Type: `A`
- Value: the Elastic IP

That gives you `demo.sandbox582.opentlc.com`.

**4. Upload the app** from your laptop:

```bash
cd ~/Downloads/"cve-backport-demo 2"
ssh -i ~/Downloads/your-key.pem ec2-user@<ELASTIC-IP> "sudo mkdir -p /opt/remediation-demo && sudo chown ec2-user /opt/remediation-demo"
rsync -av --exclude node_modules --exclude .git \
  -e "ssh -i ~/Downloads/your-key.pem" \
  ./ ec2-user@<ELASTIC-IP>:/opt/remediation-demo/
```

That includes your `.env`. Confirm it arrived and is not world-readable:

```bash
ssh -i ~/Downloads/your-key.pem ec2-user@<ELASTIC-IP> "ls -l /opt/remediation-demo/.env"
```

**5. Run the setup script** on the instance:

```bash
ssh -i ~/Downloads/your-key.pem ec2-user@<ELASTIC-IP>
cd /opt/remediation-demo
sudo bash deploy/setup.sh demo.sandbox582.opentlc.com demo
```

It installs Node and Caddy, creates a service account, writes a systemd unit,
obtains a Let's Encrypt certificate, and prints the URL, username, and a
generated password. **Save the password — it is not stored in plaintext.**

**6. Check it.** Open the URL, log in, run the pipeline once.

```bash
sudo journalctl -u remediation-demo -f    # app logs
sudo systemctl status caddy               # TLS / proxy
```

### Before sending the link

- Click **Reset** so your manager lands on a clean screen.
- Tell them the site expires when the sandbox does.
- Consider a **fine-grained GitHub token scoped to only the demo repo**, so a
  leaked server can do nothing else. You already have one; keep it that way.

### Tearing down

Delete the sandbox from RHDP My Services. That removes the instance, the
Elastic IP, and the DNS record in one action. Then revoke the GitHub token at
Settings → Developer settings, and rotate the Anthropic key if the box was up
for long.

---

## Notes on the setup

- The app binds to `127.0.0.1:4559`; only Caddy can reach it.
- Caddy terminates TLS with an automatic Let's Encrypt certificate, which is
  why a real DNS name is required — an IP address will not work.
- systemd runs it as an unprivileged `remediation` user with `ProtectSystem`,
  `PrivateTmp`, and a single writable path (`lib/`, where the component file
  and candidate patch live).
- State is in memory. Restarting the service clears any pending patch; the
  component file on disk persists until Reset.
