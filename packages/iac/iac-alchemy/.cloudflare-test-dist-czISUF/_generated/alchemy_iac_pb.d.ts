import type { GenFile, GenMessage } from "@bufbuild/protobuf/codegenv2";
import type { Message } from "@bufbuild/protobuf";
/**
 * Describes the file alchemy_iac.proto.
 */
export declare const file_alchemy_iac: GenFile;
/**
 * @generated from message hobo.iac.alchemy.v1.ResourceScope
 */
export type ResourceScope = Message<"hobo.iac.alchemy.v1.ResourceScope"> & {
    /**
     * @generated from field: string resource_id = 1;
     */
    resourceId: string;
    /**
     * @generated from field: string resource_type = 2;
     */
    resourceType: string;
    /**
     * @generated from field: string provider_id = 3;
     */
    providerId: string;
    /**
     * @generated from field: string provider_account_ref = 4;
     */
    providerAccountRef: string;
    /**
     * @generated from field: string product_id = 5;
     */
    productId: string;
};
/**
 * Describes the message hobo.iac.alchemy.v1.ResourceScope.
 * Use `create(ResourceScopeSchema)` to create a new message.
 */
export declare const ResourceScopeSchema: GenMessage<ResourceScope>;
/**
 * @generated from message hobo.iac.alchemy.v1.Target
 */
export type Target = Message<"hobo.iac.alchemy.v1.Target"> & {
    /**
     * @generated from field: string target_id = 1;
     */
    targetId: string;
    /**
     * @generated from field: string tenant_id = 2;
     */
    tenantId: string;
    /**
     * @generated from field: string stack_name = 3;
     */
    stackName: string;
    /**
     * @generated from field: string stage = 4;
     */
    stage: string;
    /**
     * @generated from field: string program_resource_id = 5;
     */
    programResourceId: string;
    /**
     * @generated from field: string source_digest = 6;
     */
    sourceDigest: string;
    /**
     * @generated from field: string inventory_evidence_ref = 7;
     */
    inventoryEvidenceRef: string;
    /**
     * @generated from field: repeated hobo.iac.alchemy.v1.ResourceScope resources = 8;
     */
    resources: ResourceScope[];
};
/**
 * Describes the message hobo.iac.alchemy.v1.Target.
 * Use `create(TargetSchema)` to create a new message.
 */
export declare const TargetSchema: GenMessage<Target>;
