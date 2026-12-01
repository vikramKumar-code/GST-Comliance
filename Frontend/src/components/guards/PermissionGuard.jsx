import { useAuth } from '../../context/AuthContext';
import { checkPermission } from './permissions';

/**
 * PermissionGuard component - conditionally renders UI based on user's active permissions
 */
export default function PermissionGuard({
  permission,
  children,
  fallback = null,
  renderDisabled = false,
  disabledTooltip = 'Your current role does not have permission for this action.',
}) {
  const { user } = useAuth();
  const currentRole = user?.workspaceRole || 'MEMBER';
  const hasAccess = checkPermission(currentRole, permission);

  if (hasAccess) {
    return children;
  }

  if (renderDisabled && children) {
    return (
      <span className="inline-block cursor-not-allowed opacity-50 select-none" title={disabledTooltip}>
        {children}
      </span>
    );
  }

  return fallback;
}
