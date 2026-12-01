# CandidTax GST Notice Assistant (Chrome Extension)

CA practice helper extension for `services.gst.gov.in` that connects directly to your CandidTax Backend (`/api/notices/department`).

## Install in Chrome (1 Minute)

1. Open Chrome and navigate to `chrome://extensions`.
2. Turn ON **Developer mode** (top-right toggle).
3. Click **Load unpacked** and select this `Extension/` folder (`e:\Desktop\Jobs_assignment\GST_Compliance\Extension`).
4. Pin **CandidTax GST Notice Assistant** to your Chrome toolbar.

## Configure Local vs Production Backend

- **Local Development:** Leave **CandidTax Backend URL** as `http://localhost:4000/api` (`manifest.json` grants localhost host permissions automatically).
- **Production (`https://`):**
  1. Open your deployed CandidTax web app in Chrome, click the Extension toolbar icon, and verify **CandidTax Backend URL** (e.g., `https://api.yourfirm.com/api`; if your frontend is on an `https://` URL with `CandidTax` in the domain or page title, the popup pre-fills `<origin>/api` automatically when unset).
  2. Click **Save** or **Connect from Open Web App** and click **Allow** on Chrome's optional host permission prompt for that origin.
  3. On the production backend (`Backend/.env`), configure `CHROME_EXTENSION_IDS=<your-extension-id>` (or `ALLOW_CHROME_EXTENSION_CORS=true` only when needed) so CORS permits extension requests.

## How to Use

1. **Connect:** Make sure you are signed into CandidTax (`http://localhost:5173` in local dev, or your deployed `https://...` web app in production), click the Extension icon, verify **CandidTax Backend URL**, and click **Connect from Open Web App** (or sign in with email & password). Allow Chrome's site access prompt if shown.
2. **Import Notices:** Log in on `https://services.gst.gov.in` (you enter Password + CAPTCHA yourself), open **Services → User Services → View Notices and Orders** (or **View Additional Notices and Orders**), click the bottom-right **CandidTax CA** pill, and press **Import Visible Notices**.
3. **Auto-Fill Statutory Reply:** Draft your reply inside CandidTax (`Notices & Alerts → Reply / Manage → Auto-Draft Reply`), open the reply form (`ASMT-11` / `DRC-06` / `DRC-01B` / `DRC-01C`) on `gst.gov.in`, select the notice in the floating widget, and click **Auto-Fill Reply**.
4. **Save ARN:** Attach PDF and complete EVC / DSC submission on `gst.gov.in`, then click **Save** in the Reply ARN row to sync `replyArn` and mark the notice `REPLIED`.

