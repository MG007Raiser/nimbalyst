// @vitest-environment jsdom
/**
 * The update error toast offers a manual download. That link has to lead to the
 * same repository the updater installs from: a build that updates from one
 * repository and sends a failed update to another one's download page would
 * replace the app with a different build.
 */
import React from 'react';
import { cleanup, render, screen } from '@testing-library/react';
import { createStore, Provider as JotaiProvider } from 'jotai';
import { afterEach, describe, expect, it } from 'vitest';
import electronPackage from '../../../../../package.json';
import { updateStateAtom } from '../../../store/atoms/updateState';
import { UpdateToast } from '../UpdateToast';

afterEach(cleanup);

describe('UpdateToast manual download link', () => {
  it('points at the latest release of the repository the updater installs from', () => {
    const [feed] = electronPackage.build.publish;
    const store = createStore();
    store.set(updateStateAtom, {
      state: 'error',
      updateInfo: null,
      currentVersion: '1.0.0',
      downloadProgress: null,
      errorMessage: 'Update failed',
    });

    render(
      <JotaiProvider store={store}>
        <UpdateToast />
      </JotaiProvider>,
    );

    expect(screen.getByTestId('manual-download-link').getAttribute('href')).toBe(
      `https://github.com/${feed.owner}/${feed.repo}/releases/latest`,
    );
  });
});
