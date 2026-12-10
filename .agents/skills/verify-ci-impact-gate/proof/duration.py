from pathlib import Path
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

workspace_commands = [162, 84, 957, 1252, 2661, 2089, 119, 480,
                      134, 26, 12, 91, 83, 2887, 1450]
command_worker = [Int(f"workspace_command_worker_{i}") for i in range(len(workspace_commands))]
command_placement = [And(0 <= worker, worker < 4) for worker in command_worker]
command_loads = [Sum([If(choice == worker, cost, 0)
                     for choice, cost in zip(command_worker, workspace_commands)])
                 for worker in range(4)]
check("Four workers cannot schedule the recorded workspace commands in 314.0 seconds",
      command_placement + [load <= 3140 for load in command_loads], unsat)
check("Four workers can schedule the recorded workspace commands in 314.1 seconds",
      command_placement + [load <= 3141 for load in command_loads], sat)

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

formal_attempt_5 = {
    "verify-bindles-runtime-inference": 43,
    "verify-broker-budget-authority": 140,
    "verify-broker-quote-admission": 18,
    "verify-broker-request-estimate": 36,
    "verify-build-epoch": 23,
    "verify-cd-fanout": 33,
    "verify-ci-impact-gate": 92,
    "verify-ci-pool-routing": 256,
    "verify-hobo-budget-fallback": 68,
    "verify-hobo-embedded-camp-binding": 23,
    "verify-hobo-local-work-binding": 122,
    "verify-hosting-evidence-time": 40,
    "verify-promotion-verification": 104,
    "verify-workflow-replay": 118,
    "verify-yard-local-hosting": 185,
}
repo = Path(__file__).resolve().parents[4]
priority_file = repo / "scripts/checks/formal-skill-seconds.tsv"
priority = {name: int(seconds) for name, seconds in
            (row.split() for row in priority_file.read_text().splitlines())}
replay_loads = [0] * len(workers)
for name in sorted(formal_attempt_5, key=lambda name: (-priority.get(name, 0), name)):
    first_free = replay_loads.index(min(replay_loads))
    replay_loads[first_free] += formal_attempt_5[name]
if max(replay_loads) > 331:
    raise AssertionError(f"Recorded four-worker dispatch exceeded 331 seconds: {replay_loads}")

formal_jobs = sorted(formal_attempt_5.values(), reverse=True)
formal_assignment = [Int(f"broad_formal_{i}") for i in range(len(formal_jobs))]
formal_loads = [Sum([If(choice == worker, duration, 0)
                     for choice, duration in zip(formal_assignment, formal_jobs)]) for worker in workers]
formal_valid = [And(choice >= 0, choice < len(workers)) for choice in formal_assignment]
check("No assignment can fit the recorded broad formal workload into 325 seconds on four workers",
      formal_valid + [load <= 325 for load in formal_loads], unsat)
check("The recorded broad formal workload admits a 326-second four-worker schedule",
      formal_valid + [load <= 326 for load in formal_loads], sat)

shards_from_run_48122026310 = [542, 504, 483, 823, 699, 727, 542, 453]
placements = [Int(f"workspace_worker_{i}") for i in range(len(shards_from_run_48122026310))]
placed = [And(0 <= worker, worker < len(workers)) for worker in placements]
workspace_loads = [Sum([If(choice == worker, seconds, 0)
                        for choice, seconds in zip(placements, shards_from_run_48122026310)]) for worker in workers]
check("Four workers cannot finish the recorded workspace shards in 1275 seconds",
      placed + [load <= 1275 for load in workspace_loads], unsat)
check("The recorded workspace shards admit a 1276-second four-worker schedule",
      placed + [load <= 1276 for load in workspace_loads], sat)

setup_seconds_run_48163395449_attempt_4 = 76
serial_lane_seconds_run_48163395449_attempt_4 = [450, 445, 137, 293, 221]
serial_completion = Int("recorded_serial_completion")
check("Packing the observed broad PR work into buckets on paper cannot shorten its serial runner",
      [serial_completion >= setup_seconds_run_48163395449_attempt_4 + Sum(serial_lane_seconds_run_48163395449_attempt_4),
       serial_completion <= 300], unsat)
check("With observed setup the longest workspace shard exceeds five minutes even on its own runner",
      [serial_completion >= setup_seconds_run_48163395449_attempt_4 + 399,
       serial_completion <= 300], unsat)

retained, setup_removed, new_lookup, new_load, pull = Ints(
    "retained setup_removed new_lookup new_load pull"
)
worker_inputs = [seconds >= 0 for seconds in (retained, setup_removed, new_lookup, new_load, pull)]
native = retained + setup_removed
published = retained + new_lookup + new_load + pull
check("Published worker reuse saves time exactly when its lookup, transfer and load cost less than the native build",
      worker_inputs + [(published < native) != (new_lookup + new_load + pull < setup_removed)], unsat)

archive_bytes, range_bytes, offset = Ints("archive_bytes range_bytes archive_offset")
range_partition = [archive_bytes > 0, 8 * (range_bytes - 1) < archive_bytes,
                   archive_bytes <= 8 * range_bytes, 0 <= offset, offset < archive_bytes]
range_membership = [If(And(i * range_bytes <= offset, offset < (i + 1) * range_bytes), 1, 0)
                    for i in range(8)]
check("Every pinned package byte belongs to exactly one bounded request",
      range_partition + [Sum(range_membership) != 1], unsat)
check("Omitting the last nonempty request loses bytes from the pinned AWS package",
      range_partition + [archive_bytes == 220565636, Sum(range_membership[:7]) == 0], sat)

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

sdk_shard, cli_shard, mcp_shard, oci_shards = Ints("sdk_shard cli_shard mcp_shard oci_shards")
assignment_bounds = [oci_shards >= 1] + [And(0 <= shard, shard < oci_shards)
                    for shard in (sdk_shard, cli_shard, mcp_shard)]
sdk_builds = 1 + If(cli_shard == sdk_shard, 0, 1) + If(
    Or(mcp_shard == sdk_shard, mcp_shard == cli_shard), 0, 1)
cli_builds = 1 + If(mcp_shard == cli_shard, 0, 1)
check("The release candidate chain needs at least one SDK and one CLI build",
      assignment_bounds + [sdk_builds + cli_builds < 2], unsat)
check("Sharing the release shard attains the minimum number of candidate builds",
      assignment_bounds + [sdk_shard == cli_shard, cli_shard == mcp_shard,
                           sdk_builds + cli_builds != 2], unsat)
check("Splitting the SDK from its CLI consumer causes a redundant SDK build",
      assignment_bounds + [sdk_shard != cli_shard, sdk_builds > 1], sat)

legacy_bytes, slim_bytes, full_bytes = Ints("legacy_bytes slim_bytes full_bytes")
archive_bytes = [legacy_bytes > 0, slim_bytes > 0, full_bytes > 0]
legacy_only_before = slim_bytes + full_bytes + legacy_bytes
check("A daemon that accepts only the legacy archive needs exactly one payload transfer",
      archive_bytes + [legacy_only_before - legacy_bytes != slim_bytes + full_bytes], unsat)
legacy_accepts, slim_accepts, full_accepts = Ints("legacy_accepts slim_accepts full_accepts")
archive_results = [And(0 <= accepts, accepts <= 1)
                   for accepts in (legacy_accepts, slim_accepts, full_accepts)]
legacy_first = If(legacy_accepts == 1, 1, If(slim_accepts == 1, 1, full_accepts))
oci_first = If(slim_accepts == 1, 1, If(full_accepts == 1, 1, legacy_accepts))
check("Archive preference cannot change whether any format verifies the image identity",
      archive_results + [legacy_first != oci_first], unsat)
check("Removing the legacy fallback loses valid images when only that archive is accepted",
      archive_results + [legacy_accepts == 1, slim_accepts == 0, full_accepts == 0], sat)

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

identity, verify, route_report, report = Ints("identity verify route_report report")
inputs = [identity >= 0, verify >= 0, route_report >= 0, report >= 0]
finish = Int("finish")
fork_join = identity + verify
earliest = If(fork_join > route_report, fork_join, route_report) + report
schedule = inputs + [finish >= fork_join + report, finish >= route_report + report]
check("No legal schedule publishes before both validation and reporter routing finish",
      schedule + [finish < earliest], unsat)
check("Starting validation and reporter routing together attains the critical-path bound",
      inputs + [Not(And(earliest >= fork_join + report, earliest >= route_report + report))], unsat)
check("Serial reporter routing loses exactly the overlap available with validation",
      inputs + [fork_join + route_report + report - earliest !=
                If(fork_join < route_report, fork_join, route_report)], unsat)

runner_setup, unchanged_validation = Ints("runner_setup unchanged_validation")
fast_path = [runner_setup >= 69, unchanged_validation >= 0,
             identity == runner_setup, verify == unchanged_validation, finish <= 60]
check("The measured hosted setup alone makes a one-minute workflow infeasible",
      schedule + fast_path, unsat)

same_tree, local_archive, remote_reader = Ints("same_tree local_archive remote_reader")
branch_inputs = [And(0 <= flag, flag <= 1)
                 for flag in (same_tree, local_archive, remote_reader)]
scoped_install = same_tree == 1
single_compiler = And(scoped_install, local_archive == 0, remote_reader == 0)
check("A changed or unresolved tree cannot use scoped dependency installation",
      branch_inputs + [same_tree == 0, scoped_install], unsat)
check("The cold plugin build cannot bypass either available Turbo cache tier",
      branch_inputs + [single_compiler, local_archive + remote_reader > 0], unsat)
check("An identical tree with neither cache tier can compile the plugin directly",
      branch_inputs + [same_tree == 1, local_archive == 0, remote_reader == 0,
                       Not(single_compiler)], unsat)

cold_install, runner_and_fabric, plugin_compile, generated_check, bundle, toolchain, plugin_check, action_lock = Ints(
    "cold_install runner_and_fabric plugin_compile generated_check bundle toolchain plugin_check action_lock"
)
cold_inputs = [duration >= 0 for duration in (cold_install, runner_and_fabric,
               plugin_compile, generated_check, bundle, toolchain, plugin_check, action_lock, report)]
plugin_build = plugin_compile + generated_check + bundle
plugin_ready = If(plugin_build > toolchain, plugin_build, toolchain)
cold_plugin = plugin_ready + plugin_check
cold_validation = If(runner_and_fabric > cold_plugin, runner_and_fabric, cold_plugin)
cold_finish = cold_install + If(cold_validation >= action_lock,
                                cold_validation, action_lock) + report
check("The longest required lane bounds the cold path following dependency installation",
      cold_inputs + [finish >= cold_install + cold_validation + report,
                     finish >= cold_install + action_lock + report,
                     finish < cold_finish], unsat)
check("Parallel version-tool preparation saves the overlap with plugin build",
      cold_inputs + [plugin_build + toolchain - plugin_ready !=
                     If(plugin_build < toolchain, plugin_build, toolchain)], unsat)
check("Cold validation waits for both the contract and plugin branches",
      cold_inputs + [Or(cold_validation < runner_and_fabric,
                        cold_validation < cold_plugin)], unsat)
bundle_start, bundle_end = Ints("bundle_start bundle_end")
check("The bundle cannot complete before checked-in outputs are verified",
      cold_inputs + [bundle_start >= plugin_compile + generated_check,
                     bundle_end >= bundle_start + bundle,
                     bundle_end < plugin_build], unsat)

image_build = Int("image_build")
check("A cold production path with the measured 168-second SDK build cannot meet 60 seconds",
      [image_build >= 168, finish >= image_build, finish <= 60], unsat)

fleet = Ints("authority_image witness_image relay_image")
fleet_longest = If(fleet[0] > fleet[1], fleet[0], fleet[1])
fleet_longest = If(fleet_longest > fleet[2], fleet_longest, fleet[2])
fleet_bounds = [seconds >= 0 for seconds in fleet]
check("With three independent runners the Fleet stage attains its longest-image bound",
      fleet_bounds + [Not(And(*[fleet_longest >= seconds for seconds in fleet]))], unsat)
check("The Fleet stage cannot finish sooner without shortening an image build",
      fleet_bounds + [finish >= seconds for seconds in fleet] + [finish < fleet_longest], unsat)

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
