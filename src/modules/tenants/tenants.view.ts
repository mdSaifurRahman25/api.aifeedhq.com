import {
  EnrichedTenantMember,
  TenantMembershipSummary,
} from './tenants.service.js';

export function serializeTenantMembership(item: TenantMembershipSummary) {
  return {
    id: item.tenant._id.toString(),
    name: item.tenant.name,
    slug: item.tenant.slug,
    status: item.tenant.status,
    preferredCurrency: item.tenant.preferredCurrency,
    role: item.role,
    membershipStatus: item.status,
    createdAt: item.tenant.createdAt,
  };
}

export function serializeTenantList(items: TenantMembershipSummary[]) {
  return {
    tenants: items.map(serializeTenantMembership),
  };
}

export function serializeTenantMember(member: EnrichedTenantMember) {
  return {
    id: member.id,
    tenantId: member.tenantId,
    userId: member.userId,
    email: member.email,
    name: member.name,
    role: member.role,
    status: member.status,
    createdAt: member.createdAt,
  };
}

export function serializeTenantMembers(members: EnrichedTenantMember[]) {
  return {
    members: members.map(serializeTenantMember),
  };
}
