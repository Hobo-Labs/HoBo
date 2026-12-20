import { ok, strictEqual, throws } from "node:assert/strict";
import ts from "typescript";
import { eventQueries, verifyEvents } from "./event-queries.mts";
import { semantics } from "./instructions.mts";
import { bind, parse, read } from "./syntax.mts";

function verifyBatch(text: string) {
	const source = parse(
		ts.transpileModule(text, {
			compilerOptions: {
				target: ts.ScriptTarget.ESNext,
				module: ts.ModuleKind.ESNext,
			},
		}).outputText,
	);
	const report = source.statements.find(
		(n) => ts.isFunctionDeclaration(n) && n.name?.text === "certifyReport",
	);
	ok(report && ts.isFunctionDeclaration(report) && report.body);
	const body = report.body.statements;
	const compare = (nodes: readonly ts.Statement[], terms: string[]) =>
		bind(
			parse(terms.join("\n")),
			parse(nodes.map((n) => n.getText()).join("\n")),
			new Map(),
		);
	compare(
		source.statements.filter(
			(n) => ts.isFunctionDeclaration(n) && n.name?.text === "verify",
		),
		[
			"export function verify(input,supplied){",
			"verifyInstructions();",
			"verifyRegisters();",
			"verifyFrontier();",
			"verifyCompiler();",
			"verifyExpansion();",
			"verifyComposition();",
			"verifySimulation();",
			"verifyNetworkParser();",
			"const n=parseNetwork(input);",
			"const report=supplied===undefined?route(n):supplied;",
			"const checks=certifyReport(n,report);",
			'if(supplied!==undefined)deepStrictEqual(supplied,route(n),"routing result differs from executable");',
			"return checks;}",
		],
	);
	compare(body.slice(0, 12), [
		"const model=compile(n);",
		"const stale=n.resources.filter((r)=>compareInstants(instant(r.observedAt),instant(n.now))>0||compareInstants(instant(r.observedAt+n.maxAge),instant(n.now))<0).map((r)=>r.id);",
		"deepStrictEqual(model.stale,stale);",
		'if(stale.length){deepStrictEqual(report,{status:"unknown",stale});return 0;}',
		'const lines=["(set-logic QF_NIA)","(define-fun max2 ((x Int)(y Int)) Int (ite (< x y) y x))",];',
		"const answers=[];",
		"function check(predicate,answer){lines.push(`(push)(assert ${predicate})(check-sat)(pop)`);answers.push(answer);}",
		"let serial=0;",
		"function define(expr){const id=`t${serial++}`;lines.push(`(define-fun ${id} () Int ${expr})`);return id;}",
		'let slot=0n;let count=1n,rank="0";',
		"function variable(width){strictEqual(model.p.widths.get(slot),width);const id=`x${slot++}`;",
		"lines.push(`(declare-const ${id} Int)(assert (and (>= ${id} 0) (< ${id} ${width})))`);",
		"count=count>BigInt(n.limit)?count:count*BigInt(width);",
		"rank=define(`(+ (* ${rank} ${width}) ${id})`);return id;}",
	]);
	const boundary = body.length - 10;
	strictEqual(boundary, 29);
	compare(body.slice(12, 16), eventQueries);
	compare(body.slice(16, boundary), [
		"strictEqual(slot,model.p.widths.length);",
		"const fixed=define(sum(n.resources.map((r)=>when(or(active.get(r.id)??[]),r.fixedMicros))));",
		"const totals=events.map((e)=>define(`(+ ${fixed} ${e.usage})`));",
		"const risk=define(sum(events.map((e)=>e.loss)));",
		"const scores={cost:define(sum(events.map((e,i)=>`(* ${e.weight} ${totals[i]})`))),",
		'latency:define(events.reduce((a,b)=>`(max2 ${a} ${b.delay})`,"0")),risk,};',
		"guard.push(`(>= (- 10000 ${risk}) ${n.availabilityBps})`,...totals.map((v)=>`(<= ${v} ${BigInt(n.budgetMicros)})`));",
		"const apply=(op)=>(a,b)=>define(`(let ((a ${a})(b ${b})) ${semantics[op]})`);",
		"const reg=interpret(model.p.code,{literal:String,input:(index,width)=>{",
		"strictEqual(width,model.p.widths.get(index));return `x${index}`;},",
		'plus:apply("plus"),times:apply("times"),within:apply("within"),equal:apply("equal"),peak:apply("peak"),});',
		'const axes=["cost","latency","risk"];',
		"strictEqual(model.scenarios.length,events.length);strictEqual(model.costs.length,events.length);",
		"deepStrictEqual([...model.reserve.keys()],[...active.keys()]);",
		"const allocations=model.scenarios.flatMap((s,k)=>{const e=events[k];ok(e);",
		"strictEqual(s.id,n.events[k]?.id);strictEqual(s.allocations.length,n.demands.length);",
		"const rows=s.allocations.flat();strictEqual(rows.length,e.selections.length);",
		"return [`(distinct ${reg(s.served)} ${when(e.serve,1)})`,...rows.flatMap((a,i)=>{",
		"const p=e.selections[i];ok(p);strictEqual(a.demand,p.demand);strictEqual(a.path,p.path);",
		"return [`(distinct ${reg(a.selected)} ${when(p.selected,1)})`,`(distinct ${reg(a.recovery)} ${p.recovery})`,];}),];});",
	]);
	compare(body.slice(boundary, boundary + 4), [
		'check("true","sat");',
		"check(or([",
		"`(distinct ${and(guard)} (= ${reg(model.valid)} 1))`,...allocations,",
		"...axes.map((a)=>`(distinct ${reg(model.scores[a])} ${scores[a]})`),",
		"...model.costs.map((v,i)=>`(distinct ${reg(v)} ${totals[i]})`),",
		"...model.scenarios.map((s,i)=>`(distinct ${reg(s.delay)} ${events[i]?.delay})`),",
		"...Array.from(model.reserve,([id,v])=>`(distinct (= ${reg(v)} 1) ${or(active.get(id)??[])})`),",
		']),"unsat");',
		"const complete=count<=BigInt(n.limit);",
		"lines.push(`(assert (< ${rank} ${n.limit}))`);",
	]);
	compare(body.slice(-5, -4), ["lines.push(`(assert ${and(guard)})`);"]);
	compare(body.slice(-3), [
		'const output=execFileSync(process.env.HOBO_Z3??"z3",["-in","-T:90"],{',
		'input:lines.join("\\n"),maxBuffer:Math.max(1048576,7*answers.length),encoding:"utf8",});',
		"deepStrictEqual(output.trim().split(/\\s+/),answers);return answers.length;",
	]);
	const failure = body.at(-6);
	const policy = body.at(-4);
	ok(failure && ts.isIfStatement(failure) && !failure.elseStatement);
	ok(policy && ts.isIfStatement(policy) && policy.elseStatement);
	for (const n of [failure, policy])
		strictEqual(n.expression.getText(), "!report.plan");
	compare(
		[failure],
		[
			"if(!report.plan){",
			"const visits=complete?Number(count):n.limit;",
			"const width=BigInt(model.checks.length);",
			"const rejected=new Tape();",
			"const failures=new Tape();",
			"for(const c of model.checks)failures.push({c});",
			"for(let visit=0;visit<visits&&rejected.length<width;visit++){",
			"let remaining=BigInt(visit);",
			"const choices=[];",
			"for(let i=model.p.widths.length-1n;i>=0n;i--){",
			"const radix=model.p.widths.get(i);",
			"ok(radix);",
			"const digit=Number(remaining%BigInt(radix));",
			"if(digit)choices.unshift({slot:String(i),digit});",
			"remaining/=BigInt(radix);",
			"}",
			"strictEqual(remaining,0n);",
			"const read=evaluate(model.p.code,choices);",
			"strictEqual(read(model.valid),0n);",
			"let i=0n;",
			"for(const row of failures){",
			"if(row.cursor===undefined&&read(row.c.term)===0n){",
			"row.cursor=BigInt(visit)*width+i;",
			"rejected.push(row.c.rule);",
			"}",
			"i++;",
			"}",
			"}",
			"deepStrictEqual(report.rejected,rejected.receipt());",
			'lines.push("(declare-const position Int)");',
			"let index=0n;",
			"for(const {c,cursor} of failures){",
			"const failure=`(and (= ${reg(model.valid)} 0) (= ${reg(c.term)} 0) (= position (+ (* ${rank} ${width}) ${index})))`;",
			'if(cursor===undefined)check(failure,"unsat");',
			"else{",
			'check(and([failure,`(= position ${cursor})`]),"sat");',
			'check(and([failure,`(< position ${cursor})`]),"unsat");',
			"}",
			"index++;",
			"}",
			"}",
		],
	);
	compare(
		[policy.thenStatement],
		[
			'{strictEqual(report.status,complete?"infeasible":"unknown");ok("rejected" in report);check("true","unsat");}',
		],
	);
	const named = (nodes: readonly ts.Statement[], names: string[]) =>
		nodes.filter(
			(n) =>
				ts.isVariableStatement(n) &&
				n.declarationList.declarations.some((d) =>
					names.includes(d.name.getText()),
				),
		);
	compare(named(source.statements, ["sum", "and", "or", "when"]), [
		'const sum=(terms)=>`(+ 0 ${terms.join(" ")})`;',
		'const and=(terms)=>`(and true ${terms.join(" ")})`;',
		'const or=(terms)=>`(or false ${terms.join(" ")})`;',
		"const when=(condition,value)=>`(ite ${condition} ${value} 0)`;",
	]);
	ok(ts.isBlock(policy.elseStatement));
	const feasible = policy.elseStatement.statements;
	strictEqual(feasible.length, 12);
	compare(feasible.slice(0, 1), [
		'strictEqual(report.status,complete?"optimal":"feasible");',
	]);
	compare(feasible.slice(3, 7), [
		"const frontier=report.frontier;ok(frontier);const seen=new Set();let previous=-1n;",
	]);
	compare(feasible.slice(-4), [
		"const chosen=report.plan;",
		'deepStrictEqual(chosen,frontier.find((plan)=>point(plan)[n.objective]===point(chosen)[n.objective]),"first minimum");',
		'check(`(< ${scores[n.objective]} ${point(report.plan)[n.objective]})`,"unsat");',
		'check(`(not ${or(covered)})`,"unsat");',
	]);
	const fold = feasible.at(-5);
	ok(fold);
	const holes = new Map<string, ts.Node>();
	bind(
		parse("const covered=frontier.map((plan)=>$block);"),
		parse(fold.getText()),
		holes,
	);
	const block = holes.get("$block");
	ok(block && ts.isBlock(block));
	for (const node of block.statements.slice(0, -1)) noReturn(node);

	compare(block.statements.slice(0, -21), [
		"strictEqual(plan.scenarios.length,events.length);",
		"const values=point(plan);",
		"const summary=summarize(n,plan);",
		"deepStrictEqual(summary.reserved,plan.reserved);",
		"strictEqual(summary.availabilityBps,10000-plan.unavailableBps);",
		"for(const [rank,latency] of [[9500,summary.p95Ms],[9900,summary.p99Ms],]){",
		"let below=0,atOrBelow=0;",
		"for(const [i,s] of plan.scenarios.entries()){",
		"const mass=events[i]?.weight;ok(mass!==undefined);",
		'if(s.served&&(latency==="outage"||numeric(s.latencyMs)<numeric(latency)))below+=mass;',
		'if(latency==="outage"||(s.served&&numeric(s.latencyMs)<=numeric(latency)))atOrBelow+=mass;',
		"}ok(below<rank&&rank<=atOrBelow);}",
	]);
	compare(block.statements.slice(-8, -5), [
		"deepStrictEqual(plan.reserved,n.resources.filter((r)=>plan.reserved.includes(r.id)).map((r)=>r.id));",
		"for(const [id,terms] of active)witness.push(`(= ${or(terms)} ${plan.reserved.includes(id)})`);",
		"for(const [i,e] of events.entries()){",
		"const s=plan.scenarios[i];ok(s);strictEqual(s.event,n.events[i]?.id);",
		"strictEqual(s.routes.length,s.served?n.demands.length:0);",
		"match(s.cashMicros,/^(0|[1-9][0-9]*)$/);ok(s.served===true||s.served===false);",
		"witness.push(`(= ${e.serve} ${s.served})`,`(= ${totals[i]} ${s.cashMicros})`,`(= ${e.delay} ${numeric(s.latencyMs)})`);",
		"for(const [j,r] of s.routes.entries()){strictEqual(r.demand,n.demands[j]?.id);",
		"const p=e.selections.find((x)=>x.demand===r.demand&&x.path===r.path);",
		"ok(p);ok(Number.isSafeInteger(r.recoveryMs));strictEqual(BigInt(r.recoveryMs),p.recovery);witness.push(p.selected);}}",
	]);
	compare(block.statements.slice(-21, -8), [
		'const key=axes.map((a)=>values[a]).join("/");',
		"ok(!seen.has(key));seen.add(key);",
		"let ordinal=0n;let cursor=0;let i=0n;",
		"for(const width of model.p.widths){",
		"const entry=plan.choices[cursor];let v=0;",
		"if(entry?.slot===String(i)){ok(entry.digit>0);v=entry.digit;cursor++;}",
		"ok(width&&Number.isSafeInteger(v)&&v>=0&&v<width);",
		"ordinal=ordinal*BigInt(width)+BigInt(v);i++;}",
		"strictEqual(cursor,plan.choices.length);",
		'ok(ordinal>previous,"frontier must preserve visit order");previous=ordinal;',
		"const witness=[`(= ${rank} ${ordinal})`];",
		'check(and([`(< ${rank} ${ordinal})`,...axes.map((a)=>`(= ${scores[a]} ${values[a]})`),]),"unsat");',
		"for(const a of axes) witness.push(`(= ${scores[a]} ${values[a]})`);",
	]);
	compare(block.statements.slice(-5), [
		'check(and(witness),"sat");',
		"const le=axes.map((a)=>`(<= ${scores[a]} ${values[a]})`);",
		"const lt=axes.map((a)=>`(< ${scores[a]} ${values[a]})`);",
		'check(and([...le,or(lt)]),"unsat");',
		"return `(not ${or(lt)})`;",
	]);
	function inspect(n: ts.Node) {
		if (ts.isIdentifier(n)) {
			ok(!["answers", "serial"].includes(n.text), n.getText());
			if (n.text === "count") strictEqual(n.parent.getText(), "Number(count)");
			if (n.text === "rank")
				ok(
					ts.isTemplateSpan(n.parent) ||
						ts.isBindingElement(n.parent) ||
						(ts.isBinaryExpression(n.parent) &&
							["below < rank", "rank <= atOrBelow"].includes(
								n.parent.getText(),
							)),
					n.parent.getText(),
				);
			if (n.text === "lines") {
				const statement = n.parent.parent;
				ok(ts.isCallExpression(statement));
				strictEqual(
					statement.getText(),
					'lines.push("(declare-const position Int)")',
				);
			}
		}
		ts.forEachChild(n, inspect);
	}
	function noReturn(n: ts.Node) {
		if (ts.isFunctionLike(n)) return;
		ok(!ts.isReturnStatement(n));
		ts.forEachChild(n, noReturn);
	}
	for (const n of [...body.slice(12, boundary), failure, policy]) {
		inspect(n);
		noReturn(n);
	}
}
export function verifyCertificateScope(run: (proof: string) => string) {
	const source = read("certify.mts");
	verifyBatch(source);
	verifyEvents(run);
	let registers = read("RegisterQueries.smt2");
	for (const [name, term] of Object.entries(semantics)) {
		ok(registers.includes("@" + name));
		registers = registers.replace("@" + name, term);
	}
	strictEqual(run(registers), "unsat" + "\nsat".repeat(4));
	for (const [from, to] of [
		["(+ a b)", "(* a b)"],
		["(* a b)", "(+ a b)"],
		["(< a b)", "(> a b)"],
		["(> a b)", "(>= a b)"],
		["(distinct a b)", "(= a b)"],
		["(ite picked 1 0)", "1"],
		["(distinct recovery expected)", "false"],
		["(or prefix", "(or false"],
	] as const) {
		ok(registers.includes(from));
		strictEqual(run(registers.replace(from, to)).split("\n")[0], "sat", from);
	}
	const scenarios = read("ScenarioWitness.smt2");
	strictEqual(run(scenarios), "unsat" + "\nsat".repeat(4));
	for (const [from, to] of [
		["(extend report listed)", "report"],
		["(ite reported demands 0)", "demands"],
		["(< latency cutoff)", "(<= latency cutoff)"],
		["(or outage (and served", "(and served (and served"],
		["(and served (or outage", "(or served (or outage"],
	] as const) {
		ok(scenarios.includes(from));
		strictEqual(run(scenarios.replace(from, to)).split("\n")[0], "sat", from);
	}
	const equality = read("ReportEquivalence.smt2");
	strictEqual(run(equality), "unsat" + "\nsat".repeat(4));
	for (const [from, to] of [
		["(ite supplied input actual)", "actual"],
		["(or (not supplied) (= input actual))", "true"],
		["(certificate report)", "true"],
		["(= chosen (point first))", "true"],
		["(member first)", "true"],
	] as const) {
		ok(equality.includes(from));
		strictEqual(run(equality.replace(from, to)).split("\n")[0], "sat", from);
	}
	const rejection = read("RejectionQueries.smt2");
	strictEqual(run(rejection), "unsat" + "\nsat".repeat(4));
	for (const [from, to] of [
		["(* visit width)", "visit"],
		["(< position cursor)", "(<= position cursor)"],
		["(= position cursor)", "(>= position cursor)"],
		["(ite append 1 0)", "(ite fail 1 0)"],
		["Bool (< found width)", "Bool (<= found width)"],
	] as const) {
		ok(rejection.includes(from));
		strictEqual(run(rejection.replace(from, to)).split("\n")[0], "sat", from);
	}
	const ordinal = read("OrdinalWitness.smt2");
	strictEqual(run(ordinal), "unsat" + "\nsat".repeat(5));
	for (const [from, to] of [
		["(* prefix width)", "prefix"],
		["(ite hit entry 0)", "entry"],
		["(> entry 0)", "(>= entry 0)"],
		["(< v width)", "(<= v width)"],
		["(+ cursor 1)", "cursor"],
	] as const) {
		ok(ordinal.includes(from));
		strictEqual(run(ordinal.replace(from, to)).split("\n")[0], "sat", from);
	}
	const queries = read("FrontierQueries.smt2");
	strictEqual(run(queries), "unsat" + "\nsat".repeat(5));
	for (const [from, to] of [
		["(and le lt)", "le"],
		["(<= r risk)", "true"],
		["(< l latency)", "false"],
		["(or prefix (not lt))", "(not lt)"],
		["(and earlier (= rival chosen))", "earlier"],
		["(or (< rival chosen) earlierTie)", "(< rival chosen)"],
	] as const) {
		ok(queries.includes(from));
		strictEqual(run(queries.replace(from, to)).split("\n")[0], "sat", from);
	}

	for (const [from, to] of [
		['check("true", "sat");', ""],
		["answers.push(answer);", ""],
		["...le, or(lt)", "...le"],
		["ordinal * BigInt(width)", "ordinal"],
		["entry?.slot === String(i)", "entry?.slot === String(Number(i))"],
		["strictEqual(cursor, plan.choices.length);", ""],
		["ok(entry.digit > 0);", ""],
		["(= ${rank} ${ordinal})", "(<= ${rank} ${ordinal})"],
		["rejected.receipt()", "Array.from(rejected)"],
		["row.cursor === undefined &&", ""],
		["BigInt(visit) * width + i", "BigInt(visit) + i"],
		["(< position ${cursor})", "(<= position ${cursor})"],
		["remaining % BigInt(radix)", "remaining / BigInt(radix)"],
		["rejected.length < width", "rejected.length + 1n < width"],
		['check("true", "unsat");', ""],
		["if (supplied !== undefined)", "if (supplied === undefined)"],
		["certifyReport(n, report);", "certifyReport(n, route(n));"],
		["const n = parseNetwork(input);", "const n = input;"],
		["ok(frontier);", "ok(frontier); JSON.stringify(frontier);"],
		["witness.push(p.selected);", ""],
		["x.demand === r.demand &&", ""],
		["BigInt(r.recoveryMs), p.recovery", "p.recovery, p.recovery"],
		["s.served ? n.demands.length : 0", "n.demands.length"],
		["plan.reserved.includes(id)", "true"],
		["below < rank && rank <= atOrBelow", "below <= rank && rank <= atOrBelow"],
		["(= ${totals[i]} ${s.cashMicros})", "true"],
		['plus: apply("plus")', 'plus: apply("times")'],
		["reg(a.recovery)", "reg(a.selected)"],
		["reg(s.served)", "reg(model.valid)"],
		["model.p.widths.get(index)", "model.p.widths.get(0n)"],
		["(<= ${v} ${BigInt(n.budgetMicros)})", "true"],
		["(* ${e.weight} ${totals[i]})", "0"],
		["variable(2)", "variable(3)"],
		["(not ${selected})", "true"],
		["path.lagMs === undefined", "false"],
		["d.movementMicros ?? 0", "0"],
		["BigInt(event.capacityBps ?? 10000)", "10000n"],
		["active.get(r.id)?.push(selected);", "active.get(r.id)?.push(serve);"],
		["h.queueMsPerUnit ?? 0", "0"],
		["(ite ${condition} ${value} 0)", "(ite ${condition} 0 ${value})"],
		["or(covered)", "and(covered)"],
		[
			"const values = point(plan);",
			"if (plan) return `true`; const values = point(plan);",
		],
		["point(plan)[n.objective] ===", "point(plan)[n.objective] <="],
		['check(and(witness), "sat");', ""],
		['"latency", "risk"', '"latency", "cost"'],
		["count <= BigInt(n.limit)", "count < BigInt(n.limit)"],
		["(< ${rank} ${n.limit})", "(<= ${rank} ${n.limit})"],
		["deepStrictEqual(output.trim()", "deepStrictEqual(output.trimStart()"],
		["const guard: string[] = [];", "return 0; const guard: string[] = [];"],
		[
			'lines.push("(declare-const position Int)");',
			'lines.push("(assert false)");',
		],
	] as const) {
		ok(source.includes(from), from);
		throws(() => verifyBatch(source.replace(from, to)), {
			name: "AssertionError",
		});
	}
	const proof = read("CertificateScope.smt2");
	strictEqual(run(proof), "unsat" + "\nsat".repeat(4));
	for (const [from, to] of [
		["(* count width)", "count"],
		["(* rank width)", "rank"],
		["(< ordinal limit)", "(<= ordinal limit)"],
		["(<= after limit)", "(< after limit)"],
		["Bool mismatch)", "Bool (and mismatch valid))"],
		["(and visited valid)", "valid"],
	] as const) {
		ok(proof.includes(from), from);
		strictEqual(run(proof.replace(from, to)).split("\n")[0], "sat", from);
	}
	strictEqual(
		run(read("../../calculator/model/SolverAnswers.smt2")),
		"unsat" + "\nsat".repeat(6),
	);
	console.log(
		"Routing certificates compare the whole model before restricting solver queries to visited and feasible ranks",
	);
}
