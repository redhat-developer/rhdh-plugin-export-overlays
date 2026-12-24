/** RHIDP-18089. Namespaces configured on the Keycloak catalog provider. */
export const KEYCLOAK_USER_NAMESPACE = "keycloak-users";
export const KEYCLOAK_GROUP_NAMESPACE = "keycloak-groups";

export const KEYCLOAK_NAMESPACE_CONFIG_DIR = "tests/config/keycloak-namespaces";

/** Keycloak group that both seeded users belong to. */
export const KEYCLOAK_DEVELOPERS_GROUP = "developers";

/** Static catalog component used later to observe catalog-entity read. */
export const KEYCLOAK_NAMESPACE_PROBE = "namespace-probe";

/**
 * Created in Keycloak with no group membership. The static
 * group:default/developers lists this user so a same-named group in the
 * default namespace cannot be confused with group:keycloak-groups/developers.
 *
 * The password is generated per run and stored in {@link KEYCLOAK_OUTSIDER_SECRET}.
 */
export const KEYCLOAK_OUTSIDER = {
  username: "outsider",
  email: "outsider@example.com",
  firstName: "Outside",
  lastName: "User",
} as const;

/** Namespace-local Secret that holds the generated outsider password. */
export const KEYCLOAK_OUTSIDER_SECRET = "keycloak-namespace-outsider";
