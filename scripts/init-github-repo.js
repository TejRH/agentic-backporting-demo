'use strict';

require('dotenv').config();

const { initRepo, config } = require('../lib/github');

(async () => {
  const c = config();
  if (!c.configured) {
    console.error('');
    console.error('GitHub is not configured.');
    console.error('');
    console.error('Add these to your .env file, then run this again:');
    console.error('');
    console.error('  GITHUB_TOKEN=ghp_your_token_here');
    console.error('  GITHUB_REPO=your-username/your-repo-name');
    console.error('');
    process.exit(1);
  }

  console.log('');
  console.log('Seeding demo repository…');
  console.log('');
  try {
    await initRepo((m) => console.log(m));
    console.log('');
    console.log('Next: start the app with "npm start", run the pipeline, and');
    console.log('click Approve. A real pull request will open on GitHub.');
    console.log('');
  } catch (e) {
    console.error('');
    console.error('Failed: ' + e.message);
    if (e.status === 401) {
      console.error('Your GITHUB_TOKEN was rejected. Check it has "repo" scope.');
    }
    if (e.status === 404) {
      console.error(
        'Repository not found. Check GITHUB_REPO is "owner/name" and that the'
      );
      console.error('repo exists and your token can see it.');
    }
    console.error('');
    process.exit(1);
  }
})();
