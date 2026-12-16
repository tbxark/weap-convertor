# Existing React Native host

A small hand-written app with its own navigation names, screens and counter component. The
end-to-end test integrates converted MiniProgram pages into a copy of it, the way an agent would
in a real project: reusing `Counter`, mapping page paths to the host's route names and keeping the
rest of the app untouched.
