"""Leslie matrix population model for California Halibut.

Reads age-specific biological parameters from halibut_biological_parameters.csv,
builds the Leslie matrix, and projects the population forward in time. Fishing
mortality applies only to age classes whose average length is at or above the
legal size limit (22 inches).

Two versions of recruitment are modeled:
- Linear: a fixed fraction of eggs survive to age 1 (the classic Leslie matrix).
- Density-dependent: Beverton-Holt recruitment, where egg survival falls as
  egg production rises, so a fished population can level off at a new equilibrium.

Historical hindcast: the real 1969-2019 catches (pounds) are replayed through
the density-dependent model. Each year we solve for the fishing mortality F
that removes exactly that year's catch, and unfished recruitment R0 is
calibrated (once, under the historical 22-inch limit) so the stock ends at the
2020 CDFW stock assessment's estimate of 23.5% of unfished spawning output
(eggs produced per year).
The same R0 and 1969 starting stock can then replay the catches under any
other size limit.
"""

import csv
from pathlib import Path

import numpy as np
from scipy.optimize import brentq

# Resolved relative to this file, not the current working directory, so the CSVs
# are found no matter where the code is run from (including on the web server).
PARAMETERS_FILE = Path(__file__).resolve().parent / "halibut_biological_parameters.csv"
CATCH_FILE = Path(__file__).resolve().parent / "historical_halibut_catch.csv"
LEGAL_SIZE_INCHES = 22.0

# There are no fixed constants for fishing mortality F or unfished recruitment
# R0: both come from the historical catches. historical_baseline() calibrates
# R0, and fishing_mortality_summary() gives the median F solved from 1969-2019.

# Fraction of eggs that survive to become age-1 fish. 1.0 means every egg
# survives (raw egg counts); main() replaces it with the value from
# tune_egg_survival(), which makes the unfished population stable.
EGG_SURVIVAL_RATE = 1.0

# Beverton-Holt steepness h: the fraction of unfished recruitment still produced
# when egg production is cut to 20% of unfished. Ranges from 0.2 (recruits
# proportional to eggs, no compensation) to 1.0 (recruits independent of eggs).
# Source: 2020 CDFW California Halibut Stock Assessment.
STEEPNESS = 0.9

SIMULATION_YEARS = 50

# Spawning output (eggs per year) at the start of the hindcast as a fraction of
# unfished spawning output. Source: Figure 2 of the 2020 CDFW California Halibut
# Stock Assessment, which estimates the stock was around 25% of unfished in 1971,
# after decades of fishing since 1916. (Our catch series starts in 1969.)
INITIAL_DEPLETION = 0.25

# Spawning output at the end of the hindcast (after the 2019 catch) as a fraction
# of unfished spawning output. Source: 2020 CDFW California Halibut Stock Assessment.
TARGET_FINAL_DEPLETION = 0.235

# Largest fishing mortality the catch solver will try. At F = 20 about 99% of
# legal-size fish are caught within the year, so a catch that needs more than
# this is treated as more than the legal stock can supply (a collapse year).
MAX_FISHING_MORTALITY = 20.0


def read_parameters(filename):
    """Read the parameters CSV into a dict of numpy arrays, one entry per age class, sorted by age."""
    with open(filename, newline="") as file:
        rows = sorted(csv.DictReader(file), key=lambda row: int(row["Age_Class"]))
    return {
        "age": np.array([int(row["Age_Class"]) for row in rows]),
        "length": np.array([float(row["Average_Length_Inches"]) for row in rows]),
        "natural_mortality": np.array([float(row["Natural_Mortality_Rate"]) for row in rows]),
        "fecundity": np.array([float(row["Fecundity"]) for row in rows]),
        "weight_lbs": np.array([float(row["Average_Weight_Lbs"]) for row in rows]),
    }


def read_historical_catch(filename):
    """Read Year and Total_Catch_Lbs from the historical catch CSV as two numpy arrays, sorted by year."""
    with open(filename, newline="") as file:
        rows = sorted(csv.DictReader(file), key=lambda row: int(row["Year"]))
    years = np.array([int(row["Year"]) for row in rows])
    catches_lbs = np.array([float(row["Total_Catch_Lbs"]) for row in rows])
    return years, catches_lbs


def fishing_rates(params, fishing_mortality, legal_size):
    """Fishing mortality for every age class: F at or above the legal size, 0 below it."""
    return np.where(params["length"] >= legal_size, fishing_mortality, 0.0)


def survival_probabilities(params, fishing_mortality, legal_size):
    """Annual survival for every age class, as an array.

    Mortality rates are instantaneous, so survival = exp(-Z), where total
    mortality Z = M + F for fish at or above the legal size and Z = M otherwise.
    """
    total_mortality = params["natural_mortality"] + fishing_rates(params, fishing_mortality, legal_size)
    return np.exp(-total_mortality)


def build_leslie_matrix(params, fishing_mortality, legal_size, egg_survival):
    """Build the Leslie matrix as an n x n numpy array.

    Row 0 holds the number of age-1 recruits each fish produces per year
    (eggs x egg survival); the subdiagonal entry [i+1, i] holds the
    probability of surviving from age class i to age class i+1. The last
    class is a plus-group (e.g. 15+): entry [n-1, n-1] lets its fish survive
    and stay in it instead of dying off the end of the matrix.
    """
    survival = survival_probabilities(params, fishing_mortality, legal_size)

    matrix = np.diag(survival[:-1], k=-1)
    matrix[0, :] = params["fecundity"] * egg_survival
    matrix[-1, -1] = survival[-1]

    return matrix


def dominant_eigenvalue(matrix):
    """Return the largest-magnitude eigenvalue: the population's yearly growth multiplier."""
    return max(abs(np.linalg.eigvals(matrix)))


def stable_age_distribution(matrix):
    """Return the eigenvector of the dominant eigenvalue, scaled to sum to 1.

    This is the fraction of the population in each age class once the linear
    model has run long enough for the dominant eigenvalue to take over.
    """
    eigenvalues, eigenvectors = np.linalg.eig(matrix)
    dominant = np.real(eigenvectors[:, np.argmax(abs(eigenvalues))])
    return dominant / dominant.sum()


def tune_egg_survival(params, legal_size, target=1.0, tolerance=1e-10):
    """Find the egg survival rate that makes the unfished dominant eigenvalue equal target.

    The eigenvalue rises steadily as egg survival rises, so bisection works:
    keep a low guess (eigenvalue too small) and a high guess (too large) and
    halve the gap until the eigenvalue is within tolerance of the target.
    Survival rates span many orders of magnitude, so we bisect on log10.
    """
    low, high = -15.0, 0.0  # log10 of egg survival: 1e-15 to 1
    for _ in range(200):
        middle = (low + high) / 2
        matrix = build_leslie_matrix(params, 0.0, legal_size, 10 ** middle)
        eigenvalue = dominant_eigenvalue(matrix)
        if abs(eigenvalue - target) < tolerance:
            break
        if eigenvalue < target:
            low = middle
        else:
            high = middle
    return 10 ** middle


def survivorship(params, fishing_mortality, legal_size):
    """Fish in each age class per age-1 recruit, when recruitment is constant every year.

    Each age class holds the chance of surviving from age 1 to that age. The
    plus-group also holds survivors from earlier years, which adds the
    geometric series 1 + p + p^2 + ... = 1 / (1 - p).
    """
    survival = survival_probabilities(params, fishing_mortality, legal_size)
    per_recruit = np.concatenate(([1.0], np.cumprod(survival[:-1])))
    per_recruit[-1] /= 1 - survival[-1]
    return per_recruit


def unfished_population(params, legal_size, recruits):
    """Starting population vector N0: the unfished age structure for a given number of age-1 fish."""
    return recruits * survivorship(params, 0.0, legal_size)


def eggs_per_recruit(params, fishing_mortality, legal_size):
    """Lifetime eggs produced by one age-1 recruit (phi). Fishing lowers it by killing spawners."""
    return params["fecundity"] @ survivorship(params, fishing_mortality, legal_size)


def beverton_holt_parameters(params, legal_size, steepness, unfished_recruits):
    """Convert steepness h and unfished recruitment R0 into Beverton-Holt alpha and beta.

    R(E) = alpha E / (1 + beta E). The parameters are chosen so that unfished
    egg production E0 = R0 x phi0 gives exactly R0 recruits, and 20% of E0
    gives h x R0 recruits.
    """
    phi0 = eggs_per_recruit(params, 0.0, legal_size)
    alpha = 4 * steepness / (phi0 * (1 - steepness))
    beta = (5 * steepness - 1) / (phi0 * unfished_recruits * (1 - steepness))
    return alpha, beta


def beverton_holt(eggs, alpha, beta):
    """Age-1 recruits produced from a year's eggs.

    alpha is egg survival when eggs are scarce; survival falls to
    alpha / (1 + beta E) as eggs E rise, so recruits level off at alpha / beta.
    """
    return alpha * eggs / (1 + beta * eggs)


def equilibrium_recruits(params, fishing_mortality, legal_size, alpha, beta):
    """Recruits per year once a population fished at F has leveled off (analytic).

    At equilibrium, eggs E = R x phi(F) and R = alpha E / (1 + beta E).
    Solving gives R = (alpha phi - 1) / (beta phi). If alpha phi <= 1, each
    recruit cannot replace itself even at low density, and the population dies out.
    """
    phi = eggs_per_recruit(params, fishing_mortality, legal_size)
    return max(0.0, (alpha * phi - 1) / (beta * phi))


def simulate(matrix, initial_population, years):
    """Project N_{t+1} = L @ N_t forward.

    Returns an array of shape (years + 1, n): row t is the population vector in year t.
    """
    history = np.zeros((years + 1, len(initial_population)))
    history[0] = initial_population
    for t in range(years):
        history[t + 1] = matrix @ history[t]
    return history


def simulate_density_dependent(params, fishing_mortality, legal_size, alpha, beta,
                               initial_population, years):
    """Project the population with Beverton-Holt recruitment.

    Each year, survivors move up one age class (the Leslie matrix with
    fecundity set to 0), and the new age-1 class is Beverton-Holt recruitment
    from the eggs spawned this year. Returns an array of shape (years + 1, n).
    """
    survival_matrix = build_leslie_matrix(params, fishing_mortality, legal_size, egg_survival=0.0)
    history = np.zeros((years + 1, len(initial_population)))
    history[0] = initial_population
    for t in range(years):
        eggs = params["fecundity"] @ history[t]
        history[t + 1] = survival_matrix @ history[t]
        history[t + 1, 0] = beverton_holt(eggs, alpha, beta)
    return history


def catch_fraction(params, fishing_mortality, legal_size):
    """Fraction of each age class caught in one year (Baranov catch equation).

    Fish in an age class die at total rate Z = M + F, so a fraction
    1 - exp(-Z) die during the year, and the share F / Z of those deaths is catch.
    Where Z = 0 nothing dies, so the fraction is 0 rather than 0/0.
    """
    fishing = fishing_rates(params, fishing_mortality, legal_size)
    total_mortality = params["natural_mortality"] + fishing
    deaths = fishing * (1 - np.exp(-total_mortality))
    return np.divide(deaths, total_mortality, out=np.zeros_like(total_mortality), where=total_mortality > 0)


def catch_in_numbers(params, population, fishing_mortality, legal_size):
    """Fish caught in one year.

    population can be one year's vector (returns a number) or a whole
    simulation history of shape (years + 1, n) (returns the catch in each year).
    """
    return np.sum(population * catch_fraction(params, fishing_mortality, legal_size), axis=-1)


def catch_in_lbs(params, population, fishing_mortality, legal_size):
    """Pounds of fish caught in one year: the catch in each age class times its average weight."""
    caught = population * catch_fraction(params, fishing_mortality, legal_size)
    return np.sum(caught * params["weight_lbs"], axis=-1)


def biomass(params, population):
    """Total weight of the population in pounds. Works on one vector or a whole history."""
    return population @ params["weight_lbs"]


def spawning_biomass(params, population):
    """Weight of mature fish in pounds (ages with fecundity > 0, so 3+ in our data).

    Kept for reporting stock size in pounds (and as the Schaefer K); depletion
    is measured with spawning_output() instead.
    """
    return population @ (params["weight_lbs"] * (params["fecundity"] > 0))


def spawning_output(params, population):
    """Eggs produced per year: each age class weighted by its fecundity.

    This is the depletion measure in CDFW's Figure 2. Unlike a mature/immature
    cutoff, it counts a 15-year-old (2.5 million eggs) as worth 50 three-year-olds
    (50,000 eggs). Works on one vector or a whole history.
    """
    return population @ params["fecundity"]


def solve_fishing_mortality(params, population, target_catch_lbs, legal_size):
    """Find the fishing mortality F that removes exactly target_catch_lbs this year.

    Catch rises steadily with F, from 0 at F = 0 toward the whole legal-size
    biomass as F grows without limit, so there is exactly one answer when the
    target is below that limit, and brentq (a bracketing root finder, like
    bisection but faster) finds it.

    Returns (F, collapsed). collapsed is True when the target catch is more than
    the legal-size fish can supply even at MAX_FISHING_MORTALITY; F is then
    MAX_FISHING_MORTALITY, so nearly every legal fish is caught.
    """
    if target_catch_lbs <= 0:
        return 0.0, False
    if catch_in_lbs(params, population, MAX_FISHING_MORTALITY, legal_size) <= target_catch_lbs:
        return MAX_FISHING_MORTALITY, True

    def catch_gap(fishing_mortality):
        return catch_in_lbs(params, population, fishing_mortality, legal_size) - target_catch_lbs

    return brentq(catch_gap, 0.0, MAX_FISHING_MORTALITY, xtol=1e-12, rtol=1e-12), False


def equilibrium_depletion(params, fishing_mortality, legal_size, steepness):
    """Spawning output of a population fished at constant F for a long time,
    as a fraction of unfished spawning output.

    Both are proportional to R0, so R0 cancels and any value works here.
    """
    alpha, beta = beverton_holt_parameters(params, legal_size, steepness, 1.0)
    recruits = equilibrium_recruits(params, fishing_mortality, legal_size, alpha, beta)
    fished = spawning_output(params, recruits * survivorship(params, fishing_mortality, legal_size))
    return fished / spawning_output(params, unfished_population(params, legal_size, 1.0))


def depleted_population(params, unfished_recruits, legal_size, steepness, depletion):
    """Starting population for the hindcast: the stock already fished down to `depletion`.

    "Decades of fishing" is modeled as the equilibrium under a constant F, so
    the age structure has the fewer large fish that fishing leaves behind.
    Returns (population vector, the constant F that produces it).
    """
    def depletion_gap(fishing_mortality):
        return equilibrium_depletion(params, fishing_mortality, legal_size, steepness) - depletion

    if depletion_gap(MAX_FISHING_MORTALITY) > 0:
        raise ValueError(f"No fishing mortality up to {MAX_FISHING_MORTALITY} depletes the stock to {depletion}")
    fishing_mortality = brentq(depletion_gap, 0.0, MAX_FISHING_MORTALITY, xtol=1e-12)

    alpha, beta = beverton_holt_parameters(params, legal_size, steepness, unfished_recruits)
    recruits = equilibrium_recruits(params, fishing_mortality, legal_size, alpha, beta)
    return recruits * survivorship(params, fishing_mortality, legal_size), fishing_mortality


def hindcast(params, catches_lbs, unfished_recruits, legal_size=LEGAL_SIZE_INCHES,
             steepness=STEEPNESS, initial_depletion=INITIAL_DEPLETION, initial_population=None):
    """Replay the historical catches through the density-dependent model.

    Starts from the depleted population, then each year solves for the F that
    removes that year's catch, moves survivors up one age class, and adds
    Beverton-Holt recruits from that year's eggs.

    initial_population overrides the starting stock (initial_depletion is then
    ignored). Pass the calibrated 22-inch run's first row to replay the same
    catches from the same 1969 stock under a different size limit.

    Returns a dict:
    - population: shape (years + 1, n); row t is the start of year t, and the
      last row is the stock after the final year's catch.
    - fishing_mortality, collapsed, catch_lbs: one entry per catch year.
      catch_lbs is the catch actually taken, which falls short of the
      historical catch in collapse years.
    - spawning_output: eggs produced per year for every row of population.
    - spawning_biomass: pounds of mature fish for every row (for reference).
    - depletion: spawning output / unfished spawning output for every row.
    - initial_fishing_mortality: the constant F behind the starting population
      (None when initial_population was passed in).
    """
    alpha, beta = beverton_holt_parameters(params, legal_size, steepness, unfished_recruits)
    unfished_output = spawning_output(params, unfished_population(params, legal_size, unfished_recruits))
    if initial_population is None:
        initial, initial_fishing_mortality = depleted_population(params, unfished_recruits, legal_size,
                                                                 steepness, initial_depletion)
    else:
        initial, initial_fishing_mortality = np.asarray(initial_population, dtype=float), None

    population = np.zeros((len(catches_lbs) + 1, len(initial)))
    population[0] = initial
    fishing_mortality = np.zeros(len(catches_lbs))
    collapsed = np.zeros(len(catches_lbs), dtype=bool)
    caught = np.zeros(len(catches_lbs))
    for t, catch in enumerate(catches_lbs):
        fishing_mortality[t], collapsed[t] = solve_fishing_mortality(params, population[t], catch, legal_size)
        caught[t] = catch_in_lbs(params, population[t], fishing_mortality[t], legal_size)
        survival_matrix = build_leslie_matrix(params, fishing_mortality[t], legal_size, egg_survival=0.0)
        eggs = params["fecundity"] @ population[t]
        population[t + 1] = survival_matrix @ population[t]
        population[t + 1, 0] = beverton_holt(eggs, alpha, beta)

    output = spawning_output(params, population)
    return {
        "population": population,
        "fishing_mortality": fishing_mortality,
        "collapsed": collapsed,
        "catch_lbs": caught,
        "spawning_output": output,
        "spawning_biomass": spawning_biomass(params, population),
        "depletion": output / unfished_output,
        "initial_fishing_mortality": initial_fishing_mortality,
    }


def calibrate_unfished_recruits(params, catches_lbs, legal_size=22.0, steepness=0.9,
                                initial_depletion=0.25, target_final_depletion=0.235,
                                tolerance=1e-9):
    """Find the unfished recruitment R0 whose hindcast ends at target_final_depletion
    (spawning output after the last year's catch / unfished spawning output).

    A bigger R0 means a bigger stock, so the same catches take a smaller share
    of it and the final depletion is higher. That makes bisection work: keep an
    R0 that ends too low and one that ends too high, and halve the gap. R0 could
    be anywhere from thousands to billions of fish, so we bisect on log10(R0).
    """
    def final_depletion(log_recruits):
        result = hindcast(params, catches_lbs, 10 ** log_recruits, legal_size, steepness, initial_depletion)
        return result["depletion"][-1]

    low, high = 3.0, 10.0  # log10 of R0: 1,000 to 10 billion age-1 fish
    if not final_depletion(low) < target_final_depletion < final_depletion(high):
        raise ValueError(f"Final depletion {target_final_depletion} is not reachable with R0 "
                         f"between 10^{low:g} and 10^{high:g}")
    for _ in range(200):
        middle = (low + high) / 2
        depletion = final_depletion(middle)
        if abs(depletion - target_final_depletion) < tolerance:
            break
        if depletion < target_final_depletion:
            low = middle
        else:
            high = middle
    return 10 ** middle


def historical_baseline(params, catches_lbs, steepness=STEEPNESS):
    """Calibrate R0 under the historical 22-inch limit and return (R0, that hindcast).

    This is the one calibration everything else reuses: replays under other
    size limits start from this run's 1969 stock with this R0.
    """
    recruits = calibrate_unfished_recruits(params, catches_lbs, LEGAL_SIZE_INCHES, steepness,
                                           INITIAL_DEPLETION, TARGET_FINAL_DEPLETION)
    return recruits, hindcast(params, catches_lbs, recruits, LEGAL_SIZE_INCHES, steepness, INITIAL_DEPLETION)


def replay_size_limit(params, catches_lbs, recruits, baseline, size_limit, steepness=STEEPNESS):
    """Replay the same historical catches under a different size limit.

    Uses the calibrated R0 and the baseline's 1969 stock, so the only thing that
    changes is which fish the catch is taken from.
    """
    return hindcast(params, catches_lbs, recruits, size_limit, steepness,
                    initial_population=baseline["population"][0])


def fishing_mortality_summary(result):
    """Median, middle half (25th-75th percentile), mean, min and max of the solved F,
    leaving out collapse years.

    In a collapse year F is just the solver's cap (MAX_FISHING_MORTALITY), not
    a real estimate, so it would distort the mean and max.
    """
    solved = result["fishing_mortality"][~result["collapsed"]]
    return {
        "median": float(np.median(solved)),
        "p25": float(np.percentile(solved, 25)),
        "p75": float(np.percentile(solved, 75)),
        "mean": float(np.mean(solved)),
        "min": float(np.min(solved)),
        "max": float(np.max(solved)),
        "years_used": int(len(solved)),
        "collapse_years_left_out": int(result["collapsed"].sum()),
    }


def check_hindcast_catches(params, result, catches_lbs, legal_size, tolerance=1e-6):
    """Self-check: the solved F in each year must reproduce that year's catch from the CSV.

    Feeds each year's population and F back into catch_in_lbs() and compares
    with the CSV catch in every year that did not collapse (in a collapse year
    the stock could not supply the catch, so a mismatch is expected). Raises
    AssertionError on a mismatch and returns the largest relative error.
    """
    largest_error = 0.0
    for t, catch in enumerate(catches_lbs):
        if result["collapsed"][t]:
            continue
        reproduced = catch_in_lbs(params, result["population"][t], result["fishing_mortality"][t], legal_size)
        error = abs(reproduced - catch) / catch
        assert error < tolerance, f"Year index {t}: model catch {reproduced:,.0f} lbs vs. CSV {catch:,.0f} lbs"
        largest_error = max(largest_error, error)
    return largest_error


def print_matrix(matrix, params):
    """Print the matrix with age-class labels."""
    header = "age " + "".join(f"{age:>11}" for age in params["age"])
    print(header)
    for age, row in zip(params["age"], matrix):
        print(f"{age:>3} " + "".join(f"{value:>11.4g}" for value in row))


def main():
    params = read_parameters(PARAMETERS_FILE)

    # Calibrate first: R0 and the historical F used below both come from the catches.
    years, catches_lbs = read_historical_catch(CATCH_FILE)
    unfished_recruits, result = historical_baseline(params, catches_lbs)
    summary = fishing_mortality_summary(result)
    historical_f = summary["median"]

    raw = build_leslie_matrix(params, 0.0, LEGAL_SIZE_INCHES, EGG_SURVIVAL_RATE)
    egg_survival = tune_egg_survival(params, LEGAL_SIZE_INCHES)
    print(f"Unfished eigenvalue with egg survival {EGG_SURVIVAL_RATE}: {dominant_eigenvalue(raw):.4f}")
    print(f"Tuned egg survival rate: {egg_survival:.4e}")

    matrix = build_leslie_matrix(params, historical_f, LEGAL_SIZE_INCHES, egg_survival)
    fished = params["age"][params["length"] >= LEGAL_SIZE_INCHES]
    print(f"Fishing mortality F = {historical_f:.4f} ({years[0]}-{years[-1]} historical median) applied to "
          f"ages {fished[0]}-{fished[-1]} (length >= {LEGAL_SIZE_INCHES} in)")
    print(f"Dominant eigenvalue: {dominant_eigenvalue(matrix):.10f}\n")
    print_matrix(matrix, params)

    initial_population = unfished_population(params, LEGAL_SIZE_INCHES, unfished_recruits)
    history = simulate(matrix, initial_population, SIMULATION_YEARS)
    totals = history.sum(axis=1)
    print(f"\nLinear model at the historical median F, starting unfished:")
    print(f"{'year':>4} {'total fish':>14} {'vs. year 0':>11}")
    for year in range(0, SIMULATION_YEARS + 1, 10):
        print(f"{year:>4} {totals[year]:>14,.0f} {totals[year] / totals[0]:>11.4f}")

    alpha, beta = beverton_holt_parameters(params, LEGAL_SIZE_INCHES, STEEPNESS, unfished_recruits)
    print(f"\nBeverton-Holt recruitment, steepness h = {STEEPNESS}")
    print(f"Egg survival at low density (alpha): {alpha:.4e}")
    unfished_eggs = unfished_recruits * eggs_per_recruit(params, 0.0, LEGAL_SIZE_INCHES)
    unfished_egg_survival = beverton_holt(unfished_eggs, alpha, beta) / unfished_eggs
    print(f"Egg survival at unfished density:    {unfished_egg_survival:.4e} "
          f"(linear model's tuned value: {egg_survival:.4e})")

    print(f"\n{'F':>5} {'total, year ' + str(SIMULATION_YEARS):>18} {'equilibrium':>14} "
          f"{'catch/year':>12}")
    for fishing_mortality in [0.0, 0.1, 0.2, round(historical_f, 3), 0.5, 1.0, 2.0]:
        history = simulate_density_dependent(params, fishing_mortality, LEGAL_SIZE_INCHES,
                                             alpha, beta, initial_population, SIMULATION_YEARS)
        recruits = equilibrium_recruits(params, fishing_mortality, LEGAL_SIZE_INCHES, alpha, beta)
        equilibrium_total = recruits * survivorship(params, fishing_mortality, LEGAL_SIZE_INCHES).sum()
        catch = catch_in_numbers(params, history[-1], fishing_mortality, LEGAL_SIZE_INCHES)
        print(f"{fishing_mortality:>5} {history[-1].sum():>18,.0f} {equilibrium_total:>14,.0f} "
              f"{catch:>12,.0f}")

    print(f"\nHistorical hindcast {years[0]}-{years[-1]}: start at {INITIAL_DEPLETION:.1%} of unfished "
          f"spawning output, calibrate R0 to end at {TARGET_FINAL_DEPLETION:.1%}")
    unfished = unfished_population(params, LEGAL_SIZE_INCHES, unfished_recruits)
    print(f"Calibrated R0: {unfished_recruits:,.0f} age-1 fish/year")
    print(f"Unfished spawning output: {spawning_output(params, unfished):,.0f} eggs/year "
          f"(spawning biomass {spawning_biomass(params, unfished):,.0f} lbs)")
    print(f"Constant F behind the {years[0]} starting stock: {result['initial_fishing_mortality']:.4f}")

    print(f"\n{'year':>4} {'catch (lbs)':>14} {'F':>8} {'eggs (billions)':>16} {'depletion':>10}")
    for t, year in enumerate(years):
        if t % 5 == 0 or year == years[-1]:
            flag = "  COLLAPSE" if result["collapsed"][t] else ""
            print(f"{year:>4} {catches_lbs[t]:>14,.0f} {result['fishing_mortality'][t]:>8.4f} "
                  f"{result['spawning_output'][t] / 1e9:>16,.1f} {result['depletion'][t]:>10.1%}{flag}")
    print(f"After {years[-1]} catch: depletion {result['depletion'][-1]:.4%}")
    print(f"Collapse years: {years[result['collapsed']].tolist() or 'none'}")
    highest = np.argsort(result["fishing_mortality"])[::-1][:3]
    print("Highest F: " + ", ".join(f"{years[t]} F = {result['fishing_mortality'][t]:.3f}"
                                    for t in sorted(highest)))

    error = check_hindcast_catches(params, result, catches_lbs, LEGAL_SIZE_INCHES)
    print(f"Self-check passed: solved F reproduces every non-collapsed year's catch "
          f"(largest relative error {error:.2e})")

    print(f"\nHistorical F ({summary['years_used']} years, {summary['collapse_years_left_out']} collapse "
          f"years left out): median {summary['median']:.3f}, mean {summary['mean']:.3f}, "
          f"range {summary['min']:.3f}-{summary['max']:.3f}")

    print(f"\nSame catches, same R0 and {years[0]} stock, different size limits:")
    print(f"{'limit (in)':>10} {'final depletion':>16} {'lowest':>8} {'collapse years':>15} "
          f"{'catch taken':>12}")
    for size_limit in [0, 15, 22, 26, 30, 35]:
        replay = replay_size_limit(params, catches_lbs, unfished_recruits, result, size_limit)
        print(f"{size_limit:>10} {replay['depletion'][-1]:>16.1%} {replay['depletion'].min():>8.1%} "
              f"{int(replay['collapsed'].sum()):>15} {replay['catch_lbs'].sum() / catches_lbs.sum():>12.1%}")


if __name__ == "__main__":
    main()
