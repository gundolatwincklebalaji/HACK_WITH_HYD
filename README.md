# Hindsight AP — AI-Powered Accounts Payable Intelligence Platform

Hindsight AP is an intelligent financial operations platform that extracts incoming invoices, validates them against historical vendor baselines and three-way procurement matches, detects anomalies using deterministic statistical rules, and **remembers verified human reviewer decisions** across future invoices using **Persistent Hindsight Memory**.

---

## Key Capabilities

1. **Persistent Hindsight Memory (Episodic, Semantic, Procedural)**
   - **Semantic Memory**: Verified vendor bank references, payment terms, median/IQR unit prices, and reviewer-approved exceptions (`LEARNED FROM REVIEWER`).
   - **Episodic Memory**: Historical invoice settlements, disputes, corrections, and human audit outcomes.
   - **Procedural Memory**: AP governance rules (e.g., mandatory bank-change payment holds, duplicate guards, three-way match thresholds).
   - **Live Before/After Toggle**: Toggle **Hindsight Memory ON / OFF** in the workspace to observe how verified reviewer decisions suppress approved exceptions while preserving critical holds.

2. **Deterministic Financial Anomaly & Risk Engine**
   - Exact & normalized near-duplicate invoice detection.
   - Bank-detail mismatch critical hold.
   - Robust statistical unit-price & quantity outlier analysis (median, MAD, IQR, sample-size aware).
   - Arithmetic & GST tax calculation verification.
   - Three-Way Matching across Purchase Orders (PO), Goods Receipt Notes (GRN), and Vendor Invoices.
   - Explainable, configurable risk scoring (`0–100`) and hard-stop controls.

3. **Document AI Extraction & Conversational Finance Assistant**
   - Upload `PDF`, `PNG`, `JPG`, or `CSV` invoices with structured JSON extraction (`@google/genai` Interactions API + deterministic parser fallback).
   - Ask natural-language questions grounded strictly in retrieved database records and Hindsight memories.

4. **Interactive 3D Vendor Intelligence Network**
   - Three.js WebGL network visualizing Vendors, Invoices, and Anomalies with orbit controls, node selection, suspicious relationship highlighting, and 2D table fallback.

---

## Running the Full-Stack App (Node.js + Vite + SQLite)

```bash
npm install
cp .env.example .env
npm run dev
```

Open `http://localhost:3000`. On first boot, the server initializes `hindsight_ap.db` and seeds 5 synthetic Indian enterprise vendors, 50 historical settled invoices, PO/GRN records, and 10 active demo/test scenarios.

Run automated backend tests:
```bash
npm test
```

---

## Running the Standalone Python FastAPI Backend (`backend/`)

### macOS / Linux
```bash
cd backend
python3 -m venv .venv
source .venv/bin/activate
pip install -r requirements.txt
cp .env.example .env
uvicorn app.main:app --reload --port 8000
pytest
```

### Windows PowerShell
```powershell
cd backend
python -m venv .venv
.\.venv\Scripts\Activate.ps1
pip install -r requirements.txt
Copy-Item .env.example .env
uvicorn app.main:app --reload --port 8000
pytest
```

FastAPI interactive documentation is available at `http://localhost:8000/docs`.

---

## 60-Second Demo Walkthrough

1. Open **Invoice Intelligence** and click **2. Suspicious Invoice** (`FW-INV1025`).
2. Observe **Risk Score 75/100 (HOLD PAYMENT)** with flags for **Bank-Detail Mismatch** (`UNKN-XXXX9824` vs `ICIC-XXXX7830`), **Unit Price Anomaly** (`₹1,650` vs `₹1,200`, `+37.5%`), and **Payment-Term Change** (`Net 7` vs `Net 30`).
3. Click **Approve (Record Exception)** on the `₹1,650` price anomaly and **Reject (Hold & Flag)** on the `UNKN-XXXX9824` bank mismatch. Both decisions persist to Hindsight Memory.
4. Click **3. Same Price Again** (`FW-INV1028`, billed at `₹1,650` with `UNKN-XXXX9824`). With **Hindsight Memory ON**, the price anomaly is automatically suppressed (`LEARNED FROM REVIEWER`), while the high-severity bank mismatch remains flagged!
5. Toggle **Hindsight Memory OFF** in the top bar to watch the price warning return immediately, proving live memory recall.
6. Click **Reset Demo** at any time to restore the initial synthetic state.
