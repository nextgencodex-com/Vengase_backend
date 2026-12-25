use strict;
use warnings;

# ── Secret and malware guard ──
# perl secret-guard.pl --staged   checks what is about to be committed (pre-commit hook)
# perl secret-guard.pl --all      checks every tracked file (CI)
# Prints file, line and rule only, never the matched value.
# A false positive in the secret rules can be waived with "secret-guard:allow" on that line.

my $mode = $ARGV[0] // '--staged';
die "usage: secret-guard.pl --staged|--all\n" unless $mode eq '--staged' || $mode eq '--all';

# Diffing the index against the empty tree lists every tracked line as added.
my $empty_tree = '4b825dc642cb6eb9a060e54bf8d69288fbee4904';
my @base = $mode eq '--all' ? ($empty_tree) : ();
my @git  = ('git', '-c', 'core.quotepath=off', 'diff', '--cached', '--no-color', '--no-ext-diff',
            '--no-textconv', '--no-renames');

my @findings;
sub report { push @findings, "  $_[0]: $_[1]"; }

# ── File names ──
# Flutter bundles .env as an asset, so it may be tracked there; its contents are still checked.
my $pubspec = `git show :pubspec.yaml 2>&1`;
my $env_is_asset = $? == 0 && $pubspec =~ /^\s*-\s*\.env\s*$/m;

open(my $names, '-|', @git, '--name-only', '--diff-filter=ACMR', '-z', @base) or die "git diff failed: $!\n";
{
  local $/ = "\0";
  while (my $f = <$names>) {
    chomp $f;
    if ($f =~ m{(^|/)\.env(\.[^/]+)?$} && $f !~ /\.(example|sample|template)$/) {
      my $empty = `git rev-parse ":$f" 2>&1` =~ /^e69de29bb2d1d6434b8b29ae775ad8c2e48c5391/;
      report($f, '.env file must not be committed') unless $empty || ($f eq '.env' && $env_is_asset);
    }
    report($f, 'private key or keystore file') if $f =~ /\.(p12|pfx|jks|keystore|p8)$/i;
    report($f, 'service account file') if $f =~ /(service-?account|firebase-adminsdk)[^\/]*\.json$/i && $f !~ /example|sample|template/i;
  }
}
close($names) or die "git diff failed\n";

# ── File contents ──
my @secret_rules = (
  ['private key',        qr/-----BEGIN [A-Z ]*PRIVATE KEY-----(?:\\n)*(?:[A-Za-z0-9+\/]{40}|\s*$)/],
  ['AWS access key',     qr/\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/],
  ['OpenAI/Anthropic key', qr/\bsk-[A-Za-z0-9_-]{20,}/],
  ['Stripe live key',    qr/\b[sr]k_live_[A-Za-z0-9]{16,}/],
  ['GitHub token',       qr/\b(?:gh[pousr]_[A-Za-z0-9]{36}|github_pat_[A-Za-z0-9_]{50,})/],
  ['Slack token',        qr/\bxox[abprs]-[A-Za-z0-9-]{10,}/],
  ['Google API key',     qr/\bAIza[0-9A-Za-z_-]{35}/],
);
my $assigned = qr/(?:api[_-]?key|secret|private[_-]?key|access[_-]?token|auth[_-]?token)["']?\s*[:=]\s*["']([A-Za-z0-9_\-+\/=.]{20,})["']/i;
my $placeholder = qr/your|example|placeholder|change|dummy|fake|test|local|stoqo-(?:dev|super)|xxxx/i;
# Firebase client config: these keys ship inside the app and are not secrets.
my $client_config = qr{(?:^|/)(?:google-services\.json|GoogleService-Info\.plist|firebase_options\.dart)$};

open(my $diff, '-|', @git, '-U0', '--diff-filter=ACMRD', @base) or die "git diff failed: $!\n";
binmode $diff;
my ($file, $line, $in_header) = ('', 0, 1);
while (my $l = <$diff>) {
  $l =~ s/\r?\n\z//;
  if ($l =~ /^diff --git /) { $in_header = 1; next; }
  if ($in_header) {
    if ($l =~ m{^\+\+\+ "?b/(.*?)"?\t?$}) { $file = $1; }
    elsif ($l =~ m{^--- "?a/(.*?)"?\t?$}) { $file = $1; }
  }
  if ($l =~ /^\@\@ -\d+(?:,\d+)? \+(\d+)/) { $in_header = 0; $line = $1; next; }
  next if $in_header;

  if ($l =~ /^-/) {
    report($file, '.env ignore rule removed') if $file =~ /(^|\/)\.gitignore$/ && $l =~ /^-\.env\*?\s*$/;
    next;
  }
  next unless $l =~ s/^\+//;
  my $at = "$file:$line";
  $line++;

  # Markers of the December 2026 repository compromise. These cannot be waived.
  report($at, 'malware marker: code hidden after a long run of spaces')
    if $l =~ /[ \t]{100,}\S/ && $file =~ /\.(?:[cm]?[jt]sx?|json|kts|gradle|dart|ya?ml|sh|bat|ps1)$/;
  report($at, 'malware marker: VS Code task that runs on folder open')
    if $file =~ m{(^|/)\.vscode/} && $l =~ /folderOpen|allowAutomaticTasks/;
  report($at, 'malware marker: text content in a font file') if $file =~ /\.(?:ttf|otf|woff2?|eot)$/i;
  report($at, 'malware marker: "node init" in package scripts')
    if $file =~ /(^|\/)package\.json$/ && $l =~ /\bnode\s+init\b/;
  report($at, 'malware marker: build starts a hidden process')
    if $file =~ /\.gradle(?:\.kts)?$/ && $l =~ /WindowStyle\s+Hidden|nohup\s+node|Start-Process/i;
  report($at, 'malware marker: config.bat hidden by .gitignore')
    if $file =~ /(^|\/)\.gitignore$/ && $l =~ /^\s*config\.bat\s*$/;

  next if $l =~ /secret-guard:allow/;
  for my $r (@secret_rules) {
    # Existing AIza keys are usually public Firebase web config, so only new ones are stopped.
    next if $r->[0] eq 'Google API key' && ($mode eq '--all' || $file =~ $client_config);
    report($at, $r->[0]) if $l =~ $r->[1];
  }
  if ($l =~ $assigned) {
    my $v = $1;
    report($at, 'hardcoded secret') if $v =~ /\d/ && $v =~ /[A-Za-z]/ && $v !~ /\.\.\.$/ && $v !~ /^AIza/ && $v !~ $placeholder;
  }
  if ($file =~ m{(^|/)\.env[^/]*$} && $l =~ /^\s*\w*(?:SECRET|API_KEY|PASSWORD|PRIVATE_KEY|TOKEN)\w*\s*=\s*["']?([^"'\s]{8,})/) {
    my $v = $1;
    report($at, 'secret value in env file') unless $v =~ /$placeholder|^<|^(?:admin|password)|^https?:\/\/[^\@]*$/i || $l =~ /-----BEGIN/;
  }
}
close($diff) or die "git diff failed\n";

# ── Result ──
if (@findings) {
  my %seen;
  my @unique = grep { !$seen{$_}++ } @findings;
  my $shown = @unique > 40 ? 40 : scalar @unique;
  print STDERR "BLOCKED by secret-guard:\n", join("\n", @unique[0 .. $shown - 1]), "\n";
  print STDERR '  ... and ', @unique - $shown, " more\n" if @unique > $shown;
  print STDERR "\nRemove the value (git restore --staged <file> unstages it). If a real key was ever pushed, rotate it.\n";
  print STDERR "For a malware marker: do not open, build or run the project. Tell the team first.\n";
  exit 1;
}
