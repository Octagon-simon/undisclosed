// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 Simon Ugorji

import { ContainerModule } from '@theia/core/shared/inversify';
import { CommandContribution } from '@theia/core/lib/common';
import { UndisclosedImportContribution } from './undisclosed-import-contribution';

/**
 * Registers the three independent VS Code import commands. The settings panel
 * invokes them through the agent host bridge; there is no menu entry.
 */
export default new ContainerModule((bind) => {
  bind(UndisclosedImportContribution).toSelf().inSingletonScope();
  bind(CommandContribution).toService(UndisclosedImportContribution);
});
