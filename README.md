
# 02-120-project
Work for 02-120 project

Live App: https://02-120-project-sooty.vercel.app/

Video Demo: https://fathom.video/share/2_FKKgs7f7yyqdTAJi_-P1x5fL9RviRa

# California Halibut Fisheries Model (02-120 Final Project)

## Scientific Question
How effectively does California's 22-inch minimum size limit protect California halibut populations compared to indiscriminate fishing (0-inch limit)?

## What the Program Does
This web application models California halibut population dynamics using three connected approaches:
1. Age-Structured Model (Leslie Matrix + Beverton–Holt + Baranov Catch): Tracks ages 1–15 with age-specific length, weight, natural mortality, and fecundity. Uses Beverton–Holt stock-recruitment (h = 0.9, matching CDFW's 2020 assessment) and Baranov's catch equation to test how fishing mortality (F) and minimum size limits affect spawning output, age structure, and yield. The "Current CA Regulation" preset is anchored to the median historical F from the hindcast.
2. Historical Hindcast & Counterfactual (1969–2019): Feeds real California commercial landings (1969–2019) plus estimated recreational landings (in pounds) into the model. Uses `scipy.optimize.brentq` to invert Baranov's equation each year for implied fishing mortality (Ft). Unfished recruitment (R0) is calibrated once under the actual 22-inch limit (starting at 25% of unfished spawning output in 1969 and matching CDFW's 23.5% estimate in 2019), then held fixed to run "what-if" counterfactuals at other size limits.
3. Schaefer Surplus-Production Baseline: Models the fishery as a single biomass pool (dP/dt = rP(1 - P/K) - H) to contrast a size-blind model against an age-structured model.

## How We Check the Model
Baranov Inversion Self-Check: Feeding the solved yearly Ft values back into `catch_in_lbs()` reproduces the observed CSV catches within floating-point precision in all non-collapsed years.
CDFW Benchmark Alignment: Spawning output depletion is plotted directly against Pacific Fishery Management Council / CDFW reference points (25% management target, 12.5% minimum stock size threshold, 23.5% 2019 status).
Schaefer Comparison & Known Limitations: Under historical catches (averaging ~1.04M lbs/yr), a simple Schaefer baseline predicts collapse, highlighting why age structure and juvenile protection matter. Key limitations of the simplified hindcast include deterministic Beverton–Holt recruitment (which omits real-world recruitment spikes such as CDFW's 1991 pulse, causing high modeled $F_t$ in 2005–2006), applying a constant 2014–2019 recreational catch average back to 1969, and pairing statewide catch with CDFW's Southern California depletion benchmark (since the 2020 Northern model could not resolve absolute scale).

## How to Run Locally
```bash
git clone [https://github.com/avenutur-cmd/02-120-project.git](https://github.com/avenutur-cmd/02-120-project.git)
cd 02-120-project
pip install -r requirements.txt
python app.py









California Department of Fish and Wildlife (2020). 2020 California Halibut Stock Assessment, Executive Summary (steepness h = 0.9, 25% initial depletion, 23.5% final depletion, 12.5% limit). 
California Department of Fish and Wildlife (2022). California Halibut, Paralichthys californicus, Enhanced Status Report (length–weight power curve, life history, commercial/recreational landings).