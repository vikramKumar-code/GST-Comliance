import { DropdownMenu } from './DropdownMenu';

/**
 * Three-dot ActionMenu for table rows and compact toolbars.
 */
export function ActionMenu({
  items = [],
  ariaLabel = 'Row actions',
  align = 'right',
  disabled = false,
  className = '',
  menuClassName = '',
}) {
  return (
    <DropdownMenu
      items={items}
      triggerVariant="kebab"
      align={align}
      disabled={disabled}
      ariaLabel={ariaLabel}
      className={className}
      menuClassName={menuClassName}
    />
  );
}

export default ActionMenu;
