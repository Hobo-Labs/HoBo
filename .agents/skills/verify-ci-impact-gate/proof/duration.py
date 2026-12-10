from z3 import And, Bools, If, Int, Ints, Not, Or, Solver, Sum, sat, unsat


def check(name, conditions, expected):
    solver = Solver()
    solver.add(*conditions)
    result = solver.check()
    if result != expected:
        raise AssertionError(f"{name}: expected {expected}, got {result}")
    print(f"{name}: {result}")


shared_setup, kept, avoided, lookup, extra_wait = Ints(
    "shared_setup kept avoided lookup extra_wait"
)
same_work = And(shared_setup >= 0, kept >= 0, avoided >= 0, lookup >= 0)
before = shared_setup + kept + avoided
after = shared_setup + kept + lookup + extra_wait

check("With equal runner wait, elapsed time falls exactly when avoided work exceeds overhead",
      [same_work, extra_wait == 0, (after < before) != (avoided > lookup)], unsat)
check("With equal runner wait, zero avoided work and positive overhead is slower",
      [same_work, extra_wait == 0, avoided == 0, lookup > 0, Not(after > before)], unsat)
check("Added runner wait can erase the reduction in executed work",
      [same_work, avoided > lookup, extra_wait > 0, after >= before], sat)

build, shard_a, shard_b, shard_c, dispatch, contention = Ints(
    "build shard_a shard_b shard_c dispatch contention"
)
durations = And(build >= 0, shard_a >= 0, shard_b >= 0, shard_c >= 0,
                dispatch >= 0, contention >= 0)
ab = If(shard_a >= shard_b, shard_a, shard_b)
longest_shard = If(ab >= shard_c, ab, shard_c)
serial_shards = shard_a + shard_b + shard_c
sequential = build + serial_shards
parallel = build + longest_shard + dispatch + contention

check("Parallel shards reduce wall time exactly when overlap exceeds dispatch and contention",
      [durations, (parallel < sequential) !=
       (serial_shards - longest_shard > dispatch + contention)], unsat)
check("A tested-tree checkpoint cannot beat the time spent on required remaining work",
      [same_work, extra_wait >= 0, after < shared_setup + kept], unsat)
check("Contention can erase a positive parallel overlap",
      [durations, serial_shards > longest_shard, parallel >= sequential], sat)

setup, verification, publication, wall, baseline = Ints(
    "setup verification publication wall baseline"
)
setup_path = And(setup >= 0, verification >= 0, publication >= 0,
                 baseline > 0, wall >= setup + verification + publication)
check("Lane-only acceleration cannot meet a budget already exceeded by mandatory setup",
      [setup_path, setup * 30 > baseline, wall * 30 <= baseline], unsat)

trigger, ready_a, ready_b, report = Ints("trigger ready_a ready_b report")
handoff = Int("handoff")
completed_path = And(setup >= 0, shard_a >= 0, shard_b >= 0, handoff >= 0,
                     ready_a == trigger + setup + shard_a,
                     ready_b == trigger + setup + shard_b,
                     report == If(ready_a >= ready_b, ready_a, ready_b) + handoff)
check("Concurrent required branches share one strict end-to-end deadline",
      [completed_path,
       (report - trigger < 600) != And(ready_a + handoff < trigger + 600,
                                       ready_b + handoff < trigger + 600)], unsat)
check("Successful individually sub-budget serial jobs can miss the path deadline",
      [setup == 0, shard_a == 360, shard_b == 360, handoff == 0,
       shard_a < 600, shard_b < 600, setup + shard_a + shard_b + handoff >= 600], sat)

jobs = [123, 82, 77, 56, 55, 43, 38, 35, 31, 31, 20, 18, 18, 15]
assignment = [Int(f"formal_worker_{i}") for i in range(len(jobs))]
workers = range(4)
assigned = [And(worker >= 0, worker < len(workers)) for worker in assignment]
loads = [Sum([If(choice == worker, duration, 0)
              for choice, duration in zip(assignment, jobs)]) for worker in workers]
check("Four workers cannot complete the recorded formal skill workload within 160 seconds",
      assigned + [load <= 160 for load in loads], unsat)
check("The recorded formal skill workload admits a 161-second four-worker schedule",
      assigned + [load <= 161 for load in loads], sat)

shards_from_run_48122026310 = [542, 504, 483, 823, 699, 727, 542, 453]
placements = [Int(f"workspace_worker_{i}") for i in range(len(shards_from_run_48122026310))]
placed = [And(0 <= worker, worker < len(workers)) for worker in placements]
workspace_loads = [Sum([If(choice == worker, seconds, 0)
                        for choice, seconds in zip(placements, shards_from_run_48122026310)]) for worker in workers]
check("Four workers cannot finish the recorded workspace shards in 1275 seconds",
      placed + [load <= 1275 for load in workspace_loads], unsat)
check("The recorded workspace shards admit a 1276-second four-worker schedule",
      placed + [load <= 1276 for load in workspace_loads], sat)

shards_from_run_48349349963 = [294, 333, 290, 488, 477, 479, 345, 298]
latest_placements = [Int(f"latest_workspace_worker_{i}")
                     for i in range(len(shards_from_run_48349349963))]
latest_placed = [And(0 <= worker, worker < len(workers))
                 for worker in latest_placements]
latest_loads = [Sum([If(choice == worker, seconds, 0)
                     for choice, seconds in zip(latest_placements, shards_from_run_48349349963)])
                for worker in workers]
check("PR 3637 fixed shards cannot finish within 777 seconds on four workers",
      latest_placed + [load <= 777 for load in latest_loads], unsat)
check("PR 3637 fixed shards fit in 778 seconds on four workers",
      latest_placed + [load <= 778 for load in latest_loads], sat)
check("Unlimited workers cannot finish the PR 3637 fixed shards and build in five minutes",
      [wall >= 36 + max(shards_from_run_48349349963), wall <= 300], unsat)

checkout_ms, preflight_ms, install_ms = 20_000, 9_000, 38_000
setup_ms_from_run_48364268578 = checkout_ms + preflight_ms + install_ms
check("PR 3741 cannot reach 30x with recorded checkout, preflight and install",
      [wall >= setup_ms_from_run_48364268578, wall * 30 <= 1_182_000], unsat)

exported, tracked_direct, changed_test, reads_input, config_reads = Bools(
    "exported tracked_direct changed_test reads_input config_reads"
)
unclassified = And(Not(tracked_direct), Not(exported))
whole_package = Or(exported, unclassified, config_reads)
selected_test = Or(whole_package, changed_test, reads_input)
check("Narrowing a tracked test input cannot omit the changed test or a reader",
      [Or(changed_test, reads_input, config_reads), Not(selected_test)], unsat)
check("A possible export change or unknown input keeps downstream fanout",
      [Or(exported, Not(tracked_direct)), Not(whole_package)], unsat)
check("The scope mutation that ignores readers can drop a required test",
      [tracked_direct, Not(exported), Not(changed_test), reads_input,
       Not(config_reads), Not(Or(whole_package, changed_test))], sat)

promotion, root_config, product_root, manual_fixture = Bools(
    "promotion root_config product_root manual_fixture"
)
root_changed = Or(product_root, manual_fixture)
root_typecheck = Or(root_changed, root_config)
run_root_tests = And(root_typecheck, Or(Not(promotion), root_config, product_root))
check("A manual harness fixture still typechecks in promotion",
      [promotion, manual_fixture, Not(root_typecheck)], unsat)
check("Root runtime or tooling changes keep the root test suite",
      [Or(product_root, root_config), Not(run_root_tests)], unsat)
check("Local validation can still run root tests after a manual fixture change",
      [Not(promotion), manual_fixture, Not(run_root_tests)], unsat)

prerequisite_seconds, subset_seconds = Ints("prerequisite_seconds subset_seconds")
one_pass = prerequisite_seconds + subset_seconds
two_passes = 2 * prerequisite_seconds + subset_seconds
check("The single prerequisite pass saves its repeated duration on a serial subset plan",
      [prerequisite_seconds >= 0, subset_seconds >= 0,
       two_passes - one_pass != prerequisite_seconds], unsat)

image_count, host_setup, image_work = Ints("image_count host_setup image_work")
release_inputs = [image_count >= 1, host_setup >= 0, image_work >= 0]
release_before = image_count * host_setup + image_work
release_after = host_setup + image_work
check("A single release-shard setup saves exactly the repeated host setup work",
      release_inputs + [release_before - release_after != (image_count - 1) * host_setup], unsat)

report_durations = Ints("report_a report_b report_c report_d report_e")
request_bounds = [duration >= 0 for duration in report_durations]
report_wall = Int("report_wall")
simultaneous_wall = report_durations[0]
for duration in report_durations[1:]:
    simultaneous_wall = If(duration > simultaneous_wall, duration, simultaneous_wall)
critical_path = request_bounds + [report_wall >= duration for duration in report_durations]
check("No schedule finishes the required reports before its longest request",
      critical_path + [report_wall < simultaneous_wall], unsat)
check("Starting all five reports together cannot exceed serial time without added contention",
      request_bounds + [simultaneous_wall > Sum(report_durations)], unsat)

pages_rollout = Ints("candidate_rollout stable_rollout")
pages_qualification = Ints("candidate_qualification stable_qualification")
pages_windows = [window >= 300 for window in pages_rollout + pages_qualification]
pages_before = Sum(pages_rollout + pages_qualification)
pages_after = Sum(pages_rollout)
check("The former five-minute policy required at least ten minutes for two Pages rollouts",
      pages_windows + [pages_after < 600], unsat)
check("Eligible Pages rollout reuse saves at least ten minutes of serial verification",
      pages_windows + [pages_before - pages_after < 600], unsat)

pages_short_window, pages_probe_interval, pages_drive_interval = 12, 5, 2
first_probe, second_probe, finished = Ints("first_probe second_probe finished")
pages_healthy_evidence = [
    first_probe >= 0,
    first_probe <= pages_drive_interval,
    second_probe >= first_probe + pages_probe_interval,
    second_probe <= first_probe + pages_probe_interval + pages_drive_interval,
]
check("Two successful Pages probes fit before the verification window closes",
      pages_healthy_evidence + [second_probe >= pages_short_window], unsat)
check("Two independent shortened Pages windows finish in under thirty seconds at a two-second tick",
      pages_healthy_evidence + [finished >= pages_short_window,
                                finished <= pages_short_window + pages_drive_interval,
                                2 * finished >= 30], unsat)

stable_homes, stable_workers, stable_window, stable_batches = Ints(
    "stable_homes stable_workers stable_window stable_batches")
stable_inputs = [stable_homes > 0, stable_workers == 4, stable_window > 0,
                 stable_batches * stable_workers >= stable_homes,
                 (stable_batches - 1) * stable_workers < stable_homes]
check("Independent equal-duration stable verification windows fit in four-worker batches",
      stable_inputs + [stable_batches * stable_window > stable_homes * stable_window], unsat)
check("Eight ten-second stable verification windows need twenty seconds with four workers",
      stable_inputs + [stable_homes == 8, stable_window == 10,
                       stable_batches * stable_window != 20], unsat)

sdk, cli, mcp, publish = (460, 427, 363, 375)
removed_mcp_setup = 137 + 2 + 3 + 2
observed_image_path = sdk + cli + mcp + publish
projected_image_path = observed_image_path - removed_mcp_setup
check("Even instantaneous MCP cannot meet the one-minute release target on the recorded dependency path",
      [sdk + cli + publish <= 60], unsat)
baseline_pages_jobs = 797 + 722
check("Removing the two redundant Pages windows puts both jobs below the projected image path",
      [baseline_pages_jobs - 600 >= projected_image_path], unsat)

eligible_pushes, configured_windows, qualified_windows = Ints(
    "eligible_pushes configured_windows qualified_windows"
)
cadence = [eligible_pushes >= 0, configured_windows >= 0,
           qualified_windows >= 0, qualified_windows <= configured_windows]
check("An automatic release can be admitted at most once per qualified daily window",
      cadence + [qualified_windows > configured_windows], unsat)
check("Daily batching reduces admission when eligible pushes exceed release windows",
      cadence + [eligible_pushes > configured_windows,
                 qualified_windows >= eligible_pushes], unsat)

manual_lane, planner_before, planner_after, replacement_scan = Ints(
    "manual_lane planner_before planner_after replacement_scan"
)
merge_before = shared_setup + kept + manual_lane + planner_before
merge_after = shared_setup + kept + planner_after + replacement_scan
check("The merge path is shorter exactly when avoided serial work exceeds new work",
      [same_work, manual_lane >= 0, planner_before >= 0,
       planner_after >= 0, replacement_scan >= 0,
       (merge_after < merge_before) !=
       (manual_lane + planner_before > planner_after + replacement_scan)], unsat)
