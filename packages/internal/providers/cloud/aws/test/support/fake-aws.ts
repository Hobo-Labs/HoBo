import type { TransportRequest, TransportResponse } from "@hobo/core";
import {
	type JsonObject,
	type JsonValue,
	parseJsonObject,
} from "@hobo/core/json";
import { isJsonArray, isJsonObject, isJsonString } from "@hobo/core/json-value";

export interface FakeBucket {
	location: string;
	versioning: string | undefined;
	publicAccessBlocked: boolean;
}

export interface FakeTable {
	partitionKey: string;
	billingMode: string;
}

export interface FakeQueue {
	attributes: Record<string, string>;
}

export interface FakeTopic {
	attributes: Record<string, string>;
}

export interface FakeSecret {
	description: string | undefined;
	kmsKeyId: string | undefined;
}

export interface FakeParameter {
	value: string;
	type: string;
}

export interface FakeAccount {
	readonly buckets: Map<string, FakeBucket>;
	readonly tables: Map<string, FakeTable>;
	readonly queues: Map<string, FakeQueue>;
	readonly topics: Map<string, FakeTopic>;
	readonly secrets: Map<string, FakeSecret>;
	readonly parameters: Map<string, FakeParameter>;
	readonly functions: Map<string, JsonObject>;
	readonly tags: Map<string, JsonObject>;
}

export function emptyAccount(): FakeAccount {
	return {
		buckets: new Map(),
		tables: new Map(),
		queues: new Map(),
		topics: new Map(),
		secrets: new Map(),
		parameters: new Map(),
		functions: new Map(),
		tags: new Map(),
	};
}

export const FAKE_REGION = "us-east-1";
export const FAKE_ACCOUNT = "123456789012";

function tagList(account: FakeAccount, resource: string): JsonObject[] {
	return Object.entries(account.tags.get(resource) ?? {}).map(
		([Key, Value]) => ({ Key, Value }),
	);
}

function tagsXml(
	account: FakeAccount,
	resource: string,
	element: string,
): string {
	return tagList(account, resource)
		.map(
			({ Key, Value }) =>
				`<${element}><Key>${String(Key)}</Key><Value>${String(Value)}</Value></${element}>`,
		)
		.join("");
}

function setTag(
	account: FakeAccount,
	resource: string,
	key: string | undefined,
	value: string | undefined,
): void {
	account.tags.delete(resource);
	if (key !== undefined && value !== undefined)
		account.tags.set(resource, { [key]: value });
}

function setTagList(
	account: FakeAccount,
	resource: string,
	payload: JsonObject,
): void {
	const [tag] = isJsonArray(payload.Tags) ? payload.Tags : [];
	const fields = isJsonObject(tag) ? tag : {};
	setTag(
		account,
		resource,
		isJsonString(fields.Key) ? fields.Key : undefined,
		isJsonString(fields.Value) ? fields.Value : undefined,
	);
}

export interface FakeAws {
	readonly transport: (request: TransportRequest) => Promise<TransportResponse>;
	readonly calls: TransportRequest[];
	stub(
		match: (request: TransportRequest) => boolean,
		response: TransportResponse,
	): void;
}

export function reply(status: number, body: string): TransportResponse {
	return { status, headers: {}, body };
}

export function json(status: number, value: JsonValue): TransportResponse {
	return reply(status, JSON.stringify(value));
}

export function jsonFault(
	status: number,
	type: string,
	message: string,
): TransportResponse {
	return json(status, { __type: `com.amazonaws.example#${type}`, message });
}

function xmlFault(
	status: number,
	code: string,
	message: string,
): TransportResponse {
	return reply(
		status,
		`<ErrorResponse><Error><Type>Sender</Type><Code>${code}</Code><Message>${message}</Message></Error></ErrorResponse>`,
	);
}

export function formParameters(body: string | undefined): JsonObject {
	const parsed = {};
	for (const pair of (body ?? "").split("&")) {
		if (pair === "") continue;
		const separator = pair.indexOf("=");
		const name = decodeURIComponent(
			separator < 0 ? pair : pair.slice(0, separator),
		);
		Object.assign(parsed, {
			[name]: decodeURIComponent(
				separator < 0 ? "" : pair.slice(separator + 1),
			),
		});
	}
	return parsed;
}

export function formString(parameters: JsonObject, key: string): string {
	const value = Object.hasOwn(parameters, key) ? parameters[key] : undefined;
	return isJsonString(value) ? value : "";
}

function formOptional(parameters: JsonObject, key: string): string | undefined {
	const value = Object.hasOwn(parameters, key) ? parameters[key] : undefined;
	return isJsonString(value) ? value : undefined;
}

function jsonText(record: JsonObject, key: string): string {
	const value = Object.hasOwn(record, key) ? record[key] : undefined;
	return isJsonString(value) ? value : "";
}

function queueUrlOf(name: string): string {
	return `https://sqs.${FAKE_REGION}.amazonaws.com/${FAKE_ACCOUNT}/${name}`;
}

function topicArnOf(name: string): string {
	return `arn:aws:sns:${FAKE_REGION}:${FAKE_ACCOUNT}:${name}`;
}

function queueNameFromUrl(url: string): string {
	return url.slice(url.lastIndexOf("/") + 1);
}

export function createFakeAws(account: FakeAccount): FakeAws {
	const calls: TransportRequest[] = [];
	const stubs: {
		match: (request: TransportRequest) => boolean;
		response: TransportResponse;
	}[] = [];

	async function transport(
		request: TransportRequest,
	): Promise<TransportResponse> {
		calls.push(request);
		const stubIndex = stubs.findIndex((entry) => entry.match(request));
		if (stubIndex >= 0) {
			const [stub] = stubs.splice(stubIndex, 1);
			if (stub !== undefined) return stub.response;
		}
		const url = new URL(request.url);
		const service = url.hostname.split(".")[0] ?? "";
		if (service === "s3") return s3Handler(account, request, url);
		if (service === "dynamodb") return dynamoHandler(account, request);
		if (service === "sqs") return sqsHandler(account, request);
		if (service === "sns") return snsHandler(account, request);
		if (service === "secretsmanager") return secretsHandler(account, request);
		if (service === "ssm") return ssmHandler(account, request);
		if (service === "lambda") return lambdaHandler(account, request, url);
		return reply(404, `<Error><Code>NoSuchService</Code></Error>`);
	}

	return {
		transport,
		calls,
		stub(match, response) {
			stubs.push({ match, response });
		},
	};
}

function s3Handler(
	account: FakeAccount,
	request: TransportRequest,
	url: URL,
): TransportResponse {
	const name = decodeURIComponent(url.pathname.slice(1));
	const subresource = url.search;
	const bucket = account.buckets.get(name);

	if (request.method === "PUT" && subresource === "") {
		account.buckets.set(name, {
			location: FAKE_REGION,
			versioning: undefined,
			publicAccessBlocked: false,
		});
		const body = request.body ?? "";
		setTag(
			account,
			`s3:${name}`,
			/<Key>(.*?)<\/Key>/u.exec(body)?.[1],
			/<Value>(.*?)<\/Value>/u.exec(body)?.[1],
		);
		return reply(200, "");
	}
	if (bucket === undefined) {
		return reply(
			404,
			"<Error><Code>NoSuchBucket</Code><Message>The specified bucket does not exist</Message></Error>",
		);
	}
	if (request.method === "GET" && subresource === "?location") {
		return reply(
			200,
			`<LocationConstraint>${bucket.location}</LocationConstraint>`,
		);
	}
	if (request.method === "GET" && subresource === "?tagging") {
		return account.tags.has(`s3:${name}`)
			? reply(
					200,
					`<Tagging><TagSet>${tagsXml(account, `s3:${name}`, "Tag")}</TagSet></Tagging>`,
				)
			: reply(404, "<Error><Code>NoSuchTagSet</Code></Error>");
	}
	if (request.method === "GET" && subresource === "?versioning") {
		return reply(
			200,
			bucket.versioning === undefined
				? "<VersioningConfiguration/>"
				: `<VersioningConfiguration><Status>${bucket.versioning}</Status></VersioningConfiguration>`,
		);
	}
	if (request.method === "GET" && subresource === "?publicAccessBlock") {
		return bucket.publicAccessBlocked
			? reply(
					200,
					"<PublicAccessBlockConfiguration><BlockPublicAcls>true</BlockPublicAcls></PublicAccessBlockConfiguration>",
				)
			: reply(
					404,
					"<Error><Code>NoSuchPublicAccessBlockConfiguration</Code></Error>",
				);
	}
	if (request.method === "PUT" && subresource === "?versioning") {
		bucket.versioning =
			(request.body ?? "").includes("<Status>Enabled</Status>") === true
				? "Enabled"
				: "Suspended";
		return reply(200, "");
	}
	if (request.method === "PUT" && subresource === "?publicAccessBlock") {
		bucket.publicAccessBlocked = true;
		return reply(200, "");
	}
	if (request.method === "DELETE" && subresource === "") {
		account.buckets.delete(name);
		account.tags.delete(`s3:${name}`);
		return reply(204, "");
	}
	return reply(400, "<Error><Code>MethodNotAllowed</Code></Error>");
}

function dynamoHandler(
	account: FakeAccount,
	request: TransportRequest,
): TransportResponse {
	const target = (request.headers["x-amz-target"] ?? "").split(".")[1] ?? "";
	const payload = parseJsonObject(request.body ?? "{}");
	const name = jsonText(payload, "TableName");
	const table = account.tables.get(name);

	function describe(entry: FakeTable) {
		return {
			TableName: name,
			TableArn: `arn:aws:dynamodb:${FAKE_REGION}:${FAKE_ACCOUNT}:table/${name}`,
			TableStatus: "ACTIVE",
			BillingModeSummary: { BillingMode: entry.billingMode },
			KeySchema: [{ AttributeName: entry.partitionKey, KeyType: "HASH" }],
		};
	}

	if (target === "ListTagsOfResource") {
		const arn = jsonText(payload, "ResourceArn");
		return json(200, {
			Tags: tagList(account, `dynamodb:${arn.slice(arn.lastIndexOf("/") + 1)}`),
		});
	}
	if (target === "DescribeTable") {
		return table === undefined
			? jsonFault(
					400,
					"ResourceNotFoundException",
					"Requested resource not found",
				)
			: json(200, { Table: describe(table) });
	}
	if (target === "CreateTable") {
		if (table !== undefined) {
			return jsonFault(400, "ResourceInUseException", "Table already exists");
		}
		const schema = payload.KeySchema;
		const first = isJsonArray(schema) ? schema[0] : undefined;
		const partitionKey =
			isJsonObject(first) && isJsonString(first.AttributeName)
				? first.AttributeName
				: "";
		const created: FakeTable = {
			partitionKey,
			billingMode: jsonText(payload, "BillingMode") || "PROVISIONED",
		};
		account.tables.set(name, created);
		setTagList(account, `dynamodb:${name}`, payload);
		return json(200, { TableDescription: describe(created) });
	}
	if (target === "UpdateTable") {
		if (table === undefined) {
			return jsonFault(
				400,
				"ResourceNotFoundException",
				"Requested resource not found",
			);
		}
		table.billingMode = jsonText(payload, "BillingMode") || table.billingMode;
		return json(200, { TableDescription: describe(table) });
	}
	if (target === "DeleteTable") {
		if (table === undefined) {
			return jsonFault(
				400,
				"ResourceNotFoundException",
				"Requested resource not found",
			);
		}
		account.tables.delete(name);
		account.tags.delete(`dynamodb:${name}`);
		return json(200, { TableDescription: describe(table) });
	}
	return jsonFault(400, "UnknownOperationException", target);
}

function sqsHandler(
	account: FakeAccount,
	request: TransportRequest,
): TransportResponse {
	const parameters = formParameters(request.body);
	const action = formString(parameters, "Action");

	if (action === "GetQueueUrl") {
		const name = formString(parameters, "QueueName");
		return account.queues.has(name)
			? reply(
					200,
					`<GetQueueUrlResponse><GetQueueUrlResult><QueueUrl>${queueUrlOf(name)}</QueueUrl></GetQueueUrlResult></GetQueueUrlResponse>`,
				)
			: xmlFault(
					400,
					"AWS.SimpleQueueService.NonExistentQueue",
					"The specified queue does not exist",
				);
	}
	if (action === "CreateQueue") {
		const name = formString(parameters, "QueueName");
		const attributes = {
			QueueArn: `arn:aws:sqs:${FAKE_REGION}:${FAKE_ACCOUNT}:${name}`,
		};
		for (let index = 1; index <= 10; index += 1) {
			const key = formOptional(parameters, `Attribute.${index}.Name`);
			const value = formOptional(parameters, `Attribute.${index}.Value`);
			if (key === undefined || value === undefined) break;
			Object.assign(attributes, { [key]: value });
		}
		account.queues.set(name, { attributes });
		setTag(
			account,
			`sqs:${name}`,
			formOptional(parameters, "Tag.1.Key"),
			formOptional(parameters, "Tag.1.Value"),
		);
		return reply(
			200,
			`<CreateQueueResponse><CreateQueueResult><QueueUrl>${queueUrlOf(name)}</QueueUrl></CreateQueueResult></CreateQueueResponse>`,
		);
	}
	const name = queueNameFromUrl(formString(parameters, "QueueUrl"));
	const queue = account.queues.get(name);
	if (queue === undefined) {
		return xmlFault(
			400,
			"AWS.SimpleQueueService.NonExistentQueue",
			"The specified queue does not exist",
		);
	}
	if (action === "ListQueueTags") {
		return reply(
			200,
			`<ListQueueTagsResponse><ListQueueTagsResult>${tagsXml(account, `sqs:${name}`, "Tag")}</ListQueueTagsResult></ListQueueTagsResponse>`,
		);
	}
	if (action === "GetQueueAttributes") {
		const entries = Object.entries(queue.attributes)
			.map(
				([key, value]) =>
					`<Attribute><Name>${key}</Name><Value>${value}</Value></Attribute>`,
			)
			.join("");
		return reply(
			200,
			`<GetQueueAttributesResponse><GetQueueAttributesResult>${entries}</GetQueueAttributesResult></GetQueueAttributesResponse>`,
		);
	}
	if (action === "SetQueueAttributes") {
		const key = formOptional(parameters, "Attribute.1.Name");
		const value = formOptional(parameters, "Attribute.1.Value");
		if (key !== undefined && value !== undefined) {
			Object.assign(queue.attributes, { [key]: value });
		}
		return reply(200, "<SetQueueAttributesResponse/>");
	}
	if (action === "DeleteQueue") {
		account.queues.delete(name);
		account.tags.delete(`sqs:${name}`);
		return reply(200, "<DeleteQueueResponse/>");
	}
	return xmlFault(400, "InvalidAction", action);
}

function snsHandler(
	account: FakeAccount,
	request: TransportRequest,
): TransportResponse {
	const parameters = formParameters(request.body);
	const action = formString(parameters, "Action");

	if (action === "ListTopics") {
		const members = [...account.topics.keys()]
			.map(
				(name) => `<member><TopicArn>${topicArnOf(name)}</TopicArn></member>`,
			)
			.join("");
		return reply(
			200,
			`<ListTopicsResponse><ListTopicsResult><Topics>${members}</Topics></ListTopicsResult></ListTopicsResponse>`,
		);
	}
	if (action === "CreateTopic") {
		const name = formString(parameters, "Name");
		const attributes = {};
		for (let index = 1; index <= 10; index += 1) {
			const key = formOptional(parameters, `Attributes.entry.${index}.key`);
			const value = formOptional(parameters, `Attributes.entry.${index}.value`);
			if (key === undefined || value === undefined) break;
			Object.assign(attributes, { [key]: value });
		}
		account.topics.set(name, { attributes });
		setTag(
			account,
			`sns:${name}`,
			formOptional(parameters, "Tags.member.1.Key"),
			formOptional(parameters, "Tags.member.1.Value"),
		);
		return reply(
			200,
			`<CreateTopicResponse><CreateTopicResult><TopicArn>${topicArnOf(name)}</TopicArn></CreateTopicResult></CreateTopicResponse>`,
		);
	}
	const arn =
		formString(parameters, "TopicArn") || formString(parameters, "ResourceArn");
	const name = arn.slice(arn.lastIndexOf(":") + 1);
	const topic = account.topics.get(name);
	if (topic === undefined) {
		return xmlFault(404, "NotFound", "Topic does not exist");
	}
	if (action === "ListTagsForResource") {
		return reply(
			200,
			`<ListTagsForResourceResponse><ListTagsForResourceResult><Tags>${tagsXml(account, `sns:${name}`, "member")}</Tags></ListTagsForResourceResult></ListTagsForResourceResponse>`,
		);
	}
	if (action === "GetTopicAttributes") {
		const entries = Object.entries({ TopicArn: arn, ...topic.attributes })
			.map(
				([key, value]) =>
					`<entry><key>${key}</key><value>${value}</value></entry>`,
			)
			.join("");
		return reply(
			200,
			`<GetTopicAttributesResponse><GetTopicAttributesResult><Attributes>${entries}</Attributes></GetTopicAttributesResult></GetTopicAttributesResponse>`,
		);
	}
	if (action === "SetTopicAttributes") {
		const key = formOptional(parameters, "AttributeName");
		const value = formOptional(parameters, "AttributeValue");
		if (key !== undefined && value !== undefined) {
			Object.assign(topic.attributes, { [key]: value });
		}
		return reply(200, "<SetTopicAttributesResponse/>");
	}
	if (action === "DeleteTopic") {
		account.topics.delete(name);
		account.tags.delete(`sns:${name}`);
		return reply(200, "<DeleteTopicResponse/>");
	}
	return xmlFault(400, "InvalidAction", action);
}

function secretsHandler(
	account: FakeAccount,
	request: TransportRequest,
): TransportResponse {
	const target = (request.headers["x-amz-target"] ?? "").split(".")[1] ?? "";
	const payload = parseJsonObject(request.body ?? "{}");
	const name = jsonText(payload, "SecretId") || jsonText(payload, "Name");
	const secret = account.secrets.get(name);

	function describe(entry: FakeSecret) {
		return {
			ARN: `arn:aws:secretsmanager:${FAKE_REGION}:${FAKE_ACCOUNT}:secret:${name}-AbCdEf`,
			Name: name,
			...(entry.description === undefined
				? undefined
				: { Description: entry.description }),
			...(entry.kmsKeyId === undefined
				? undefined
				: { KmsKeyId: entry.kmsKeyId }),
			Tags: tagList(account, `secretsmanager:${name}`),
		};
	}

	if (target === "DescribeSecret") {
		return secret === undefined
			? jsonFault(
					400,
					"ResourceNotFoundException",
					"Secrets Manager can't find the specified secret",
				)
			: json(200, describe(secret));
	}
	if (target === "CreateSecret") {
		if (secret !== undefined) {
			return jsonFault(
				400,
				"ResourceExistsException",
				"The operation failed because the secret already exists",
			);
		}
		const created: FakeSecret = {
			description: isJsonString(payload.Description)
				? payload.Description
				: undefined,
			kmsKeyId: isJsonString(payload.KmsKeyId) ? payload.KmsKeyId : undefined,
		};
		account.secrets.set(name, created);
		setTagList(account, `secretsmanager:${name}`, payload);
		return json(200, describe(created));
	}
	if (target === "UpdateSecret") {
		if (secret === undefined) {
			return jsonFault(
				400,
				"ResourceNotFoundException",
				"Secrets Manager can't find the specified secret",
			);
		}
		if (isJsonString(payload.Description)) {
			secret.description = payload.Description;
		}
		if (isJsonString(payload.KmsKeyId)) secret.kmsKeyId = payload.KmsKeyId;
		return json(200, describe(secret));
	}
	if (target === "DeleteSecret") {
		if (secret === undefined) {
			return jsonFault(
				400,
				"ResourceNotFoundException",
				"Secrets Manager can't find the specified secret",
			);
		}
		account.secrets.delete(name);
		account.tags.delete(`secretsmanager:${name}`);
		return json(200, describe(secret));
	}
	return jsonFault(400, "UnknownOperationException", target);
}

function ssmHandler(
	account: FakeAccount,
	request: TransportRequest,
): TransportResponse {
	const target = (request.headers["x-amz-target"] ?? "").split(".")[1] ?? "";
	const payload = parseJsonObject(request.body ?? "{}");
	const name = jsonText(payload, "Name");
	const parameter = account.parameters.get(name);

	if (target === "ListTagsForResource") {
		return json(200, {
			TagList: tagList(account, `ssm:${jsonText(payload, "ResourceId")}`),
		});
	}
	if (target === "GetParameter") {
		return parameter === undefined
			? jsonFault(400, "ParameterNotFound", "Parameter not found")
			: json(200, {
					Parameter: {
						Name: name,
						ARN: `arn:aws:ssm:${FAKE_REGION}:${FAKE_ACCOUNT}:parameter/${name}`,
						Type: parameter.type,
						Value: parameter.value,
					},
				});
	}
	if (target === "PutParameter") {
		if (parameter !== undefined && payload.Overwrite !== true) {
			return jsonFault(
				400,
				"ParameterAlreadyExists",
				"The parameter already exists",
			);
		}
		account.parameters.set(name, {
			value: jsonText(payload, "Value"),
			type: jsonText(payload, "Type") || "String",
		});
		if (parameter === undefined) setTagList(account, `ssm:${name}`, payload);
		return json(200, { Version: 1, Tier: payload.Tier ?? "Standard" });
	}
	if (target === "DeleteParameter") {
		if (parameter === undefined) {
			return jsonFault(400, "ParameterNotFound", "Parameter not found");
		}
		account.parameters.delete(name);
		account.tags.delete(`ssm:${name}`);
		return json(200, {});
	}
	return jsonFault(400, "UnknownOperationException", target);
}

function lambdaHandler(
	account: FakeAccount,
	request: TransportRequest,
	url: URL,
): TransportResponse {
	const payload = parseJsonObject(request.body ?? "{}");
	const [, , , named, part] = url.pathname.split("/");
	const name = named ?? jsonText(payload, "FunctionName");
	const existing = account.functions.get(name);
	if (request.method === "POST") {
		if (existing !== undefined)
			return json(409, { message: "Function already exist" });
		const { Code, Tags, FunctionName, Publish: _, ...configuration } = payload;
		const created = {
			Configuration: {
				...configuration,
				FunctionName: FunctionName ?? name,
				FunctionArn: `arn:aws:lambda:${FAKE_REGION}:${FAKE_ACCOUNT}:function:${name}`,
				State: "Active",
				LastUpdateStatus: "Successful",
				RevisionId: "revision-1",
			},
			Code: {
				ResolvedImageUri: isJsonObject(Code) ? (Code.ImageUri ?? "") : "",
			},
			...(Tags === undefined ? undefined : { Tags }),
		};
		account.functions.set(name, created);
		return json(201, created.Configuration);
	}
	if (existing === undefined)
		return json(404, { message: "Function not found" });
	if (request.method === "DELETE") {
		account.functions.delete(name);
		return reply(204, "");
	}
	if (request.method === "PUT" && part === "concurrency") {
		account.functions.set(name, { ...existing, Concurrency: payload });
		return json(200, payload);
	}
	return request.method === "GET"
		? json(200, existing)
		: json(400, { message: "unsupported" });
}
