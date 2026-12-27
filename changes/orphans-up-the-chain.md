---
package: virama
bump: patch
---
endOrphans now finds a run orphaned higher up its process tree (a test pool left by an exited push check) and checks every actSec, not only at step 1.
