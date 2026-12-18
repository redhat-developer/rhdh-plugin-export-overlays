import type { Page } from "@playwright/test";
import type { LoginHelper } from "@red-hat-developer-hub/e2e-test-utils/helpers";
import {
  KEYCLOAK_DEVELOPERS_GROUP,
  KEYCLOAK_GROUP_NAMESPACE,
  KEYCLOAK_NAMESPACE_PROBE,
  KEYCLOAK_OUTSIDER,
  KEYCLOAK_USER_NAMESPACE,
} from "../constants/keycloak-namespaces";
import {
  KEYCLOAK_AUTH_USERS,
  NO_USER_FOUND_IN_CATALOG_ERROR_MESSAGE,
} from "../constants/keycloak-auth";

const KEYCLOAK_ID_ANNOTATION = "keycloak.org/id";

type CatalogRelation = {
  type: string;
  targetRef: string;
};

type CatalogEntity = {
  metadata?: {
    annotations?: Record<string, string>;
  };
  relations?: CatalogRelation[];
};

type RefreshBody = {
  backstageIdentity?: {
    token?: string;
    identity?: {
      userEntityRef?: string;
      ownershipEntityRefs?: string[];
    };
  };
};

export type KeycloakSession = {
  token: string;
  userEntityRef: string;
  ownershipEntityRefs: string[];
};

export type NamespacedCatalogSnapshot = {
  namespacedUser: number;
  namespacedGroup: number;
  decoyGroup: number;
  defaultUser: number;
  outsider: number;
  probe: number;
  userEntityRef: string;
  /** Sorted memberOf targetRefs. Present so a wrong namespace shows in the poll diff. */
  userMemberOf: string;
  /** Sorted hasMember targetRefs on the namespaced developers group. */
  groupHasMembers: string;
  /** Sorted hasMember targetRefs on group:default/developers. */
  decoyMembers: string;
  /** Sorted ownership refs from the signed-in session. */
  ownershipEntityRefs: string;
  ownsNamespacedGroup: boolean;
  decoyHasKeycloakId: boolean;
  keycloakGroupHasId: boolean;
};

export const EMPTY_CATALOG_SNAPSHOT: NamespacedCatalogSnapshot = {
  namespacedUser: 0,
  namespacedGroup: 0,
  decoyGroup: 0,
  defaultUser: 0,
  outsider: 0,
  probe: 0,
  userEntityRef: "",
  userMemberOf: "",
  groupHasMembers: "",
  decoyMembers: "",
  ownershipEntityRefs: "",
  ownsNamespacedGroup: false,
  decoyHasKeycloakId: false,
  keycloakGroupHasId: false,
};

const USER_REF = `user:${KEYCLOAK_USER_NAMESPACE}/${KEYCLOAK_AUTH_USERS.test1.username}`;
const TEST2_REF = `user:${KEYCLOAK_USER_NAMESPACE}/${KEYCLOAK_AUTH_USERS.test2.username}`;
const OUTSIDER_REF = `user:${KEYCLOAK_USER_NAMESPACE}/${KEYCLOAK_OUTSIDER.username}`;
export const NAMESPACED_USER_REF = USER_REF;
export const NAMESPACED_OUTSIDER_REF = OUTSIDER_REF;
export const NAMESPACED_DEVELOPERS_REF = `group:${KEYCLOAK_GROUP_NAMESPACE}/${KEYCLOAK_DEVELOPERS_GROUP}`;

function byEntityRef(left: string, right: string): number {
  return left.localeCompare(right);
}

function relationTargets(
  entity: CatalogEntity | undefined,
  type: string,
): string {
  return (entity?.relations ?? [])
    .filter((relation) => relation.type === type)
    .map((relation) => relation.targetRef)
    .sort(byEntityRef)
    .join(",");
}

function hasKeycloakId(entity: CatalogEntity | undefined): boolean {
  return Boolean(entity?.metadata?.annotations?.[KEYCLOAK_ID_ANNOTATION]);
}

async function fetchEntity(
  page: Page,
  token: string,
  kind: string,
  namespace: string,
  name: string,
): Promise<{ status: number; entity?: CatalogEntity }> {
  const response = await page.request.get(
    `/api/catalog/entities/by-name/${kind}/${namespace}/${name}`,
    { headers: { Authorization: `Bearer ${token}` } },
  );
  if (response.status() !== 200) {
    return { status: response.status() };
  }
  const entity = (await response.json()) as CatalogEntity;
  return { status: 200, entity };
}

/**
 * loginAsKeycloakUser waits for the sidebar and throws a timeout. The
 * "unable to resolve user identity" text stays on the page, so a not-yet
 * ingested user is detected from that text rather than from error.message.
 */
async function isUserNotInCatalogYet(
  page: Page,
  error: unknown,
): Promise<boolean> {
  const message = error instanceof Error ? error.message : String(error);
  if (NO_USER_FOUND_IN_CATALOG_ERROR_MESSAGE.test(message)) {
    return true;
  }
  const pageText = await page
    .locator("body")
    .innerText()
    .catch(() => "");
  return NO_USER_FOUND_IN_CATALOG_ERROR_MESSAGE.test(pageText);
}

export async function signInKeycloakUser(
  page: Page,
  loginHelper: LoginHelper,
  username: string,
  password: string,
): Promise<KeycloakSession> {
  await page.context().clearCookies();
  await loginHelper.loginAsKeycloakUser(username, password);
  const response = await page.request.get(
    "/api/auth/keycloak/refresh?optional=&scope=&env=production",
    {
      headers: {
        // eslint-disable-next-line @typescript-eslint/naming-convention
        "x-requested-with": "XMLHttpRequest",
      },
    },
  );
  if (!response.ok()) {
    throw new Error(
      `Keycloak auth refresh failed (${response.status()} ${response.statusText()})`,
    );
  }
  const body = (await response.json()) as RefreshBody;
  const token = body.backstageIdentity?.token;
  const userEntityRef = body.backstageIdentity?.identity?.userEntityRef;
  if (!token || !userEntityRef) {
    throw new Error(
      "Keycloak auth refresh did not include a Backstage user entity ref",
    );
  }
  return {
    token,
    userEntityRef,
    ownershipEntityRefs:
      body.backstageIdentity?.identity?.ownershipEntityRefs ?? [],
  };
}

/**
 * Signs in as test1 and reads the namespaced catalog.
 * A static external token is a service principal, and the RBAC policy denies
 * those, so catalog reads use this user's session.
 *
 * Returns an empty snapshot only when sign-in failed because the user is not
 * in the catalog yet. Other failures propagate.
 */
export async function readNamespacedCatalog(
  page: Page,
  loginHelper: LoginHelper,
): Promise<NamespacedCatalogSnapshot> {
  try {
    const { username, password } = KEYCLOAK_AUTH_USERS.test1;
    const session = await signInKeycloakUser(
      page,
      loginHelper,
      username,
      password,
    );
    const namespacedUser = await fetchEntity(
      page,
      session.token,
      "user",
      KEYCLOAK_USER_NAMESPACE,
      KEYCLOAK_AUTH_USERS.test1.username,
    );
    const namespacedGroup = await fetchEntity(
      page,
      session.token,
      "group",
      KEYCLOAK_GROUP_NAMESPACE,
      KEYCLOAK_DEVELOPERS_GROUP,
    );
    const decoyGroup = await fetchEntity(
      page,
      session.token,
      "group",
      "default",
      KEYCLOAK_DEVELOPERS_GROUP,
    );
    const defaultUser = await fetchEntity(
      page,
      session.token,
      "user",
      "default",
      KEYCLOAK_AUTH_USERS.test1.username,
    );
    const outsider = await fetchEntity(
      page,
      session.token,
      "user",
      KEYCLOAK_USER_NAMESPACE,
      KEYCLOAK_OUTSIDER.username,
    );
    const probe = await fetchEntity(
      page,
      session.token,
      "component",
      "default",
      KEYCLOAK_NAMESPACE_PROBE,
    );

    return {
      namespacedUser: namespacedUser.status,
      namespacedGroup: namespacedGroup.status,
      decoyGroup: decoyGroup.status,
      defaultUser: defaultUser.status,
      outsider: outsider.status,
      probe: probe.status,
      userEntityRef: session.userEntityRef,
      userMemberOf: relationTargets(namespacedUser.entity, "memberOf"),
      groupHasMembers: relationTargets(namespacedGroup.entity, "hasMember"),
      decoyMembers: relationTargets(decoyGroup.entity, "hasMember"),
      ownershipEntityRefs: [...session.ownershipEntityRefs]
        .sort(byEntityRef)
        .join(","),
      ownsNamespacedGroup: session.ownershipEntityRefs.includes(
        NAMESPACED_DEVELOPERS_REF,
      ),
      decoyHasKeycloakId: hasKeycloakId(decoyGroup.entity),
      keycloakGroupHasId: hasKeycloakId(namespacedGroup.entity),
    };
  } catch (error) {
    if (await isUserNotInCatalogYet(page, error)) {
      return EMPTY_CATALOG_SNAPSHOT;
    }
    throw error;
  }
}

/** ownershipEntityRefs stays off this object: the token also lists the user ref. */
export const EXPECTED_NAMESPACED_CATALOG: Omit<
  NamespacedCatalogSnapshot,
  "ownershipEntityRefs"
> = {
  namespacedUser: 200,
  namespacedGroup: 200,
  decoyGroup: 200,
  defaultUser: 404,
  outsider: 200,
  probe: 200,
  userEntityRef: USER_REF,
  userMemberOf: NAMESPACED_DEVELOPERS_REF,
  groupHasMembers: [TEST2_REF, USER_REF].sort(byEntityRef).join(","),
  decoyMembers: OUTSIDER_REF,
  ownsNamespacedGroup: true,
  decoyHasKeycloakId: false,
  keycloakGroupHasId: true,
};
