"""
P2P Risk Dashboard Backend (Full Research version) - UPDATED
Added:
 - config.json persistence for dynamic threshold
 - GET /api/threshold
 - POST /api/threshold
 - POST /api/retrain  (placeholder + instructions)
Batch predictions now use configurable threshold.
"""
import os, traceback, uuid, json
from datetime import datetime
import numpy as np
import pandas as pd
import joblib
from flask import Flask, request, jsonify, render_template, send_from_directory
from sklearn.exceptions import NotFittedError
from scipy import sparse

# SHAP + plotting
try:
    import shap
    import matplotlib
    matplotlib.use("Agg")
    import matplotlib.pyplot as plt
except Exception:
    shap = None
    plt = None

app = Flask(__name__, template_folder="templates", static_folder="static")

MODEL_PATH = os.path.join("models", "catboost_model.joblib")
PREPROC_PATH = os.path.join("models", "preprocessor.joblib")
FEATURE_NAMES_PATH = os.path.join("models", "feature_names.npy")
UPLOAD_DIR = "uploads"
IMG_DIR = os.path.join("static","img")
CONFIG_PATH = os.path.join("models", "config.json")   # config file to persist threshold
os.makedirs(UPLOAD_DIR, exist_ok=True)
os.makedirs(IMG_DIR, exist_ok=True)
os.makedirs(os.path.dirname(CONFIG_PATH), exist_ok=True)

# Default config
DEFAULT_CONFIG = {
    "threshold": 0.67,   # recommended default threshold
    "last_updated": None
}

# Load / save config
def load_config():
    try:
        if os.path.exists(CONFIG_PATH):
            with open(CONFIG_PATH, "r") as f:
                cfg = json.load(f)
                # ensure threshold exists
                if "threshold" not in cfg:
                    cfg["threshold"] = DEFAULT_CONFIG["threshold"]
                return cfg
        else:
            save_config(DEFAULT_CONFIG)
            return DEFAULT_CONFIG.copy()
    except Exception as e:
        print("Could not load config:", e)
        return DEFAULT_CONFIG.copy()

def save_config(cfg):
    try:
        cfg["last_updated"] = datetime.utcnow().isoformat()
        with open(CONFIG_PATH, "w") as f:
            json.dump(cfg, f, indent=2)
    except Exception as e:
        print("Could not save config:", e)

# initialize config
config = load_config()

# Load artifacts safely
def safe_load(path):
    if not os.path.exists(path):
        print(f"❌ FILE NOT FOUND: {path}")
        return None
    try:
        obj = joblib.load(path)
        print(f"✅ Loaded: {path}")
        return obj
    except Exception as e:
        print(f"❌ Error loading {path}: {e}")
        traceback.print_exc()
        return None

model = safe_load(MODEL_PATH)
preprocessor = safe_load(PREPROC_PATH)
feature_names = None
if os.path.exists(FEATURE_NAMES_PATH):
    try:
        feature_names = np.load(FEATURE_NAMES_PATH, allow_pickle=True)
        print("✅ Loaded feature_names.npy len=", len(feature_names))
    except Exception as e:
        print("⚠ Could not load feature_names.npy:", e)
else:
    print("⚠ feature_names.npy not found")

# Extract numeric & categorical input column lists from preprocessor
def extract_inputs(preproc):
    if preproc is None:
        return [], []
    num_cols = []
    cat_cols = []
    try:
        for name, transformer, cols in preproc.transformers_:
            if name == "num":
                num_cols.extend(list(cols))
            elif name == "cat":
                cat_cols.extend(list(cols))
    except Exception as e:
        print("Could not read preprocessor.transformers_:", e)
    return num_cols, cat_cols

num_input_cols, cat_input_cols = extract_inputs(preprocessor)
print("Numeric cols sample:", num_input_cols[:20])
print("Categorical cols sample:", cat_input_cols[:20])

# Helper: robust preprocessor application for a single dataframe row
def apply_preprocessor_single(df_input):
    if preprocessor is None:
        raise RuntimeError("Preprocessor not loaded")
    df = df_input.copy()

    # ensure numeric columns present and numeric; fill missing with median or 0
    for c in num_input_cols:
        if c not in df.columns:
            df[c] = 0
        df[c] = pd.to_numeric(df[c], errors="coerce").fillna(0)

    # ensure categorical columns present as string; fill with 'Unknown'
    for c in cat_input_cols:
        if c not in df.columns:
            df[c] = "Unknown"
        df[c] = df[c].astype(str).replace({"nan":"Unknown", "None":"Unknown"}).fillna("Unknown")

    ordered = num_input_cols + cat_input_cols
    X_sub = df[ordered]

    try:
        Xp = preprocessor.transform(X_sub)
    except Exception as e:
        # try coercing and reattempt
        for c in num_input_cols:
            X_sub[c] = pd.to_numeric(X_sub[c], errors="coerce").fillna(0)
        for c in cat_input_cols:
            X_sub[c] = X_sub[c].astype(str).replace({"nan":"Unknown"}).fillna("Unknown")
        Xp = preprocessor.transform(X_sub)

    if sparse.issparse(Xp):
        Xp = Xp.toarray()
    return Xp

# SHAP explainer cache
shap_explainer = None
def get_shap_explainer():
    global shap_explainer
    if shap_explainer is not None:
        return shap_explainer
    if model is None:
        return None
    if shap is None:
        return None
    try:
        shap_explainer = shap.TreeExplainer(model)
        return shap_explainer
    except Exception as e:
        print("SHAP explainer creation failed:", e)
        try:
            shap_explainer = shap.Explainer(model)
            return shap_explainer
        except Exception as e2:
            print("Fallback SHAP explainer failed:", e2)
            return None

def compute_risk_score(prob):
    return float(round(prob*100,2))

# ----------------- Financial simulation functions -----------------
def monthly_payment(principal, monthly_rate, n_periods):
    if monthly_rate == 0:
        return principal / n_periods
    return (monthly_rate * principal) / (1 - (1 + monthly_rate) ** (-n_periods))

def balance_after_k(principal, monthly_rate, n, k, monthly_pmt):
    # balance after k payments on an amortizing loan
    if monthly_rate == 0:
        return principal - monthly_pmt * k
    return principal * (1 + monthly_rate) ** k - monthly_pmt * (((1 + monthly_rate) ** k - 1) / monthly_rate)

def simulate_financials(row_dict, pred_prob):
    """
    row_dict must contain: loan_amnt, int_rate (percent or numeric), term_num (months), optionally installment
    Returns dict with scenarios: on_time, early_short (e.g., pay at 25%), early_long (50%)
    """
    L = float(row_dict.get("loan_amnt", 0))
    term_num = int(float(row_dict.get("term_num", 36)))
    # handle int_rate string like '13.5' or '13.5%'
    iraw = row_dict.get("int_rate", 0)
    try:
        ir = float(str(iraw).replace("%",""))
    except:
        ir = 0.0
    monthly_rate = ir/100.0/12.0
    n = term_num
    monthly_pmt = monthly_payment(L, monthly_rate, n)

    # full schedule totals
    total_paid_full = monthly_pmt * n
    total_interest_full = total_paid_full - L

    def make_scenario(k_payments, label):
        bal_k = balance_after_k(L, monthly_rate, n, k_payments, monthly_pmt)
        principal_repaid = L - bal_k
        interest_received = monthly_pmt * k_payments - principal_repaid
        total_received = monthly_pmt * k_payments + bal_k
        interest_received_total = interest_received
        interest_lost = total_interest_full - interest_received_total
        roi = (total_received - L) / L
        return {
            "label": label,
            "months_paid": int(k_payments),
            "monthly_payment": round(monthly_pmt,2),
            "total_paid_until_event": round(total_received,2),
            "interest_received": round(interest_received_total,2),
            "interest_lost_vs_full": round(interest_lost,2),
            "principal_remaining_at_event": round(bal_k,2),
            "simple_roi": round(roi,4)
        }

    k25 = max(1, n//4)
    k50 = max(1, n//2)
    on_time = make_scenario(n, "on_time")
    early_short = make_scenario(k25, "early_25pct")
    early_mid = make_scenario(k50, "early_50pct")

    expected_interest = (1 - pred_prob) * on_time["interest_received"] + pred_prob * early_mid["interest_received"]
    expected_total_received = (1 - pred_prob) * on_time["total_paid_until_event"] + pred_prob * early_mid["total_paid_until_event"]

    return {
        "loan_amnt": L,
        "term_num": n,
        "int_rate_percent": ir,
        "monthly_payment": round(monthly_pmt,2),
        "total_interest_full": round(total_interest_full,2),
        "scenarios": {
            "on_time": on_time,
            "early_25pct": early_short,
            "early_50pct": early_mid
        },
        "expected_interest_received": round(expected_interest,2),
        "expected_total_received": round(expected_total_received,2),
        "expected_net_return": round(expected_total_received - L,2)
    }

# ----------------- ROUTES -----------------
@app.route("/")
def index():
    # supply sample input column names for frontend (short)
    sample_inputs = (num_input_cols + cat_input_cols)[:40]
    return render_template("index.html", sample_inputs=sample_inputs)

@app.route("/api/status")
def status():
    return jsonify({
        "model_loaded": model is not None,
        "preprocessor_loaded": preprocessor is not None,
        "shap_installed": shap is not None,
        "feature_names_count": int(len(feature_names) if feature_names is not None else 0),
        "threshold": float(config.get("threshold", DEFAULT_CONFIG["threshold"]))
    })

@app.route("/api/threshold", methods=["GET"])
def api_get_threshold():
    """Return current threshold used to generate pred_label in batch jobs."""
    return jsonify({
        "threshold": float(config.get("threshold", DEFAULT_CONFIG["threshold"])),
        "last_updated": config.get("last_updated")
    })

@app.route("/api/threshold", methods=["POST"])
def api_set_threshold():
    """
    Set a new threshold. Body: {"threshold": 0.67}
    Returns updated config.
    """
    try:
        body = request.get_json(force=True)
        if not body or "threshold" not in body:
            return jsonify({"error":"Request must contain 'threshold' field"}), 400
        t = float(body["threshold"])
        if not (0.0 <= t <= 1.0 or 0 <= t <= 100):
            return jsonify({"error":"Threshold should be in [0,1] (probability) or [0,100] (percent)"}), 400
        # accept either 0-1 probability or 0-100 percent
        if t > 1.0:
            t = t / 100.0
        config["threshold"] = float(t)
        save_config(config)
        return jsonify({"threshold": config["threshold"], "last_updated": config.get("last_updated")})
    except Exception as e:
        traceback.print_exc()
        return jsonify({"error": str(e)}), 500

@app.route("/api/predict", methods=["POST"])
def api_predict():
    try:
        if model is None:
            return jsonify({"error":"Model not loaded"}), 500
        data = request.get_json(force=True)
        if not data:
            return jsonify({"error":"No JSON body"}), 400
        df = pd.DataFrame([data])
        Xp = apply_preprocessor_single(df)
        proba = float(model.predict_proba(Xp)[0][1])
        score = compute_risk_score(proba)
        # also return category
        if score < 20:
            cat = "Low"
        elif score < 60:
            cat = "Medium"
        else:
            cat = "High"
        return jsonify({"probability": proba, "risk_score": score, "risk_category": cat})
    except Exception as e:
        traceback.print_exc()
        return jsonify({"error": str(e)}), 500

@app.route("/api/shap_local", methods=["POST"])
def api_shap_local():
    """
    Input: JSON single record
    Output: list of top-k contributions: {feature, value, shap}
    """
    if shap is None or plt is None:
        return jsonify({"error":"SHAP not installed on server"}), 500
    try:
        data = request.get_json(force=True)
        if not data:
            return jsonify({"error":"No JSON body"}), 400
        df = pd.DataFrame([data])
        Xp = apply_preprocessor_single(df)
        expl = get_shap_explainer()
        if expl is None:
            return jsonify({"error":"SHAP explainer unavailable"}), 500
        shap_values = expl.shap_values(Xp)
        if isinstance(shap_values, list):
            shap_values = shap_values[0]
        shap_values = np.array(shap_values).reshape(Xp.shape)
        # feature names mapped from feature_names.npy if available
        if feature_names is None or len(feature_names) != Xp.shape[1]:
            names = [f"f{i}" for i in range(Xp.shape[1])]
        else:
            names = list(feature_names)
        row = Xp[0]
        arr = []
        for i,n in enumerate(names):
            val = float(row[i]) if np.isfinite(row[i]) else None
            shp = float(shap_values[0,i])
            arr.append({"feature": n, "value": val, "shap": round(shp,6)})
        arr_sorted = sorted(arr, key=lambda x: abs(x["shap"]), reverse=True)[:30]
        return jsonify({"shap_local": arr_sorted})
    except Exception as e:
        traceback.print_exc()
        return jsonify({"error": str(e)}), 500

@app.route("/api/shap_global")
def api_shap_global():
    """
    Compute SHAP summary (global) PNG saved in static/img/shap_summary.png and returns URL.
    This is expensive but useful for research. Caches file by timestamp.
    """
    if shap is None or plt is None:
        return jsonify({"error":"SHAP not installed on server"}), 500
    try:
        N = 500
        synth = {}
        for c in num_input_cols:
            synth[c] = 0
        for c in cat_input_cols:
            synth[c] = "Unknown"
        df_synth = pd.DataFrame([synth]).loc[np.repeat([0], N)].reset_index(drop=True)
        Xp = preprocessor.transform(df_synth)
        if sparse.issparse(Xp):
            Xp = Xp.toarray()
        expl = get_shap_explainer()
        if expl is None:
            return jsonify({"error":"SHAP explainer unavailable"}), 500
        shap_values = expl.shap_values(Xp)
        if isinstance(shap_values, list):
            shap_values = shap_values[0]
        shap_vals = np.array(shap_values)
        out_path = os.path.join(IMG_DIR, f"shap_summary.png")
        plt.figure(figsize=(10,6))
        try:
            shap.summary_plot(shap_vals, Xp, show=False)
            plt.tight_layout()
            plt.savefig(out_path, dpi=150, bbox_inches="tight")
            plt.close()
            return jsonify({"url": f"/static/img/shap_summary.png"})
        except Exception as e:
            plt.close()
            traceback.print_exc()
            return jsonify({"error":"SHAP summary plotting failed: "+str(e)})
    except Exception as e:
        traceback.print_exc()
        return jsonify({"error": str(e)}), 500

@app.route("/api/feature-importance")
def api_feature_importance():
    try:
        if model is None:
            return jsonify({"error":"Model not loaded"}), 500
        fi = model.get_feature_importance()
        if feature_names is None:
            names = [f"f{i}" for i in range(len(fi))]
        else:
            names = list(feature_names)
            if len(names) != len(fi):
                names = names[:len(fi)]
                fi = fi[:len(names)]
        pairs = sorted(zip(names, fi), key=lambda x: x[1], reverse=True)
        top = [{"feature": p[0], "importance": float(round(p[1],4))} for p in pairs[:50]]
        return jsonify({"top_features": top})
    except Exception as e:
        traceback.print_exc()
        return jsonify({"error": str(e)}), 500

@app.route("/api/simulate", methods=["POST"])
def api_simulate():
    try:
        data = request.get_json(force=True)
        if not data:
            return jsonify({"error":"No JSON body"}), 400
        df = pd.DataFrame([data])
        proba = None
        try:
            Xp = apply_preprocessor_single(df)
            proba = float(model.predict_proba(Xp)[0][1]) if model is not None else 0.0
        except Exception:
            proba = float(data.get("pred_prob", 0.0))
        sim = simulate_financials(data, pred_prob=proba)
        sim["pred_probability"] = proba
        sim["pred_risk_score"] = compute_risk_score(proba)
        return jsonify(sim)
    except Exception as e:
        traceback.print_exc()
        return jsonify({"error": str(e)}), 500

@app.route("/api/batch_predict", methods=["POST"])
def api_batch_predict():
    if 'file' not in request.files:
        return jsonify({"error":"No file part 'file'"}), 400
    f = request.files['file']
    if f.filename == "":
        return jsonify({"error":"Empty filename"}), 400
    uid = uuid.uuid4().hex
    in_path = os.path.join(UPLOAD_DIR, f"{uid}_in.csv")
    out_path = os.path.join(UPLOAD_DIR, f"{uid}_out.csv")
    try:
        f.save(in_path)
        df = pd.read_csv(in_path, low_memory=False)
        probs = []
        preds = []
        threshold = float(config.get("threshold", DEFAULT_CONFIG["threshold"]))
        # ensure threshold is a probability in [0,1]
        if threshold > 1.0:
            threshold = threshold / 100.0

        for _, row in df.iterrows():
            try:
                xp = apply_preprocessor_single(pd.DataFrame([row.to_dict()]))
                p = float(model.predict_proba(xp)[0][1])
            except Exception:
                p = None
            probs.append(p)
            preds.append(1 if (p is not None and p >= threshold) else 0)

        df["pred_probability"] = probs
        df["risk_score"] = df["pred_probability"].apply(lambda p: round(p*100,2) if p is not None else None)
        df["pred_label"] = preds
        df.to_csv(out_path, index=False)
        return jsonify({"download": f"/download/{os.path.basename(out_path)}", "rows": len(df), "threshold_used": threshold})
    except Exception as e:
        traceback.print_exc()
        return jsonify({"error": str(e)}), 500

@app.route("/api/retrain", methods=["POST"])
def api_retrain():
    """
    Placeholder: retraining endpoint.
    Retraining a production model on-demand is environment-specific and may require:
     - Adequate CPU/GPU and memory
     - The original training pipeline, features and target label
     - Data quality checks and monitoring
    This endpoint is intentionally a safe helper that accepts a training CSV upload and returns instructions
    and a summary. It does NOT run full retraining automatically to avoid long blocking operations.

    If you want to enable retraining on this server, replace the content below with a safe training flow
    (and beware resource/time constraints).
    """
    if 'file' not in request.files:
        return jsonify({"error":"No training file uploaded. Please POST a CSV file with key 'file'"}), 400
    f = request.files['file']
    if f.filename == "":
        return jsonify({"error":"Empty filename"}), 400

    # Save uploaded training file and return a short summary + instructions for retraining
    uid = uuid.uuid4().hex
    train_path = os.path.join(UPLOAD_DIR, f"{uid}_train.csv")
    try:
        f.save(train_path)
        # quick lightweight summary
        df = pd.read_csv(train_path, nrows=1000)  # only sample rows for speed
        summary = {
            "rows_sample": int(len(df)),
            "columns": list(df.columns[:50]),
            "note": "This endpoint does NOT run a full retraining job. Running a proper retrain requires environment & time."
        }
        # Provide recommended next steps in the response for how to retrain locally / on server
        summary["recommended_steps"] = [
            "1) Inspect uploaded CSV and ensure it contains the same features and the target column (e.g. 'target' or 'label').",
            "2) Use your original training pipeline (preprocessor) to transform training data. Example: load preprocessor.joblib and call preproc.fit_transform(X_train).",
            "3) Train the CatBoost model with appropriate params, eval-set, early stopping. Save to models/catboost_model.joblib using joblib.dump().",
            "4) Optionally compute new recommended threshold (e.g. based on F1/Youden index) on validation set and update config.json via POST /api/threshold.",
            "5) Restart the app or implement dynamic model reload logic to pick up the new model file."
        ]
        summary["how_to_script"] = (
            "If you want a script to retrain on-server, I can provide one. It should:\n"
            " - load the CSV fully, split into train/val, extract X/y\n"
            " - call preprocessor.fit_transform or re-use original preprocessor\n"
            " - train CatBoostClassifier (or your chosen estimator)\n"
            " - save model via joblib.dump(MODEL_PATH)\n"
            " - (optional) recompute a threshold and save config.json\n"
        )
        return jsonify({"train_file_saved": os.path.basename(train_path), "summary": summary})
    except Exception as e:
        traceback.print_exc()
        return jsonify({"error": str(e)}), 500

@app.route("/download/<path:filename>")
def download_file(filename):
    return send_from_directory(UPLOAD_DIR, filename, as_attachment=True)

if __name__ == "__main__":
    print("Starting P2P Research Dashboard Backend...")
    print("Threshold (loaded from config):", config.get("threshold"))
    app.run(host="0.0.0.0", port=5000, debug=True)
