"""Second solver: reads the same SMT-LIB file with cvc5 and prints its answers. Usage: recheck.py FILE MILLISECONDS"""
import sys

import cvc5

solver = cvc5.Solver(cvc5.TermManager())
solver.setOption("incremental", "true")
solver.setOption("tlimit-per", sys.argv[2])
parser = cvc5.InputParser(solver)
parser.setFileInput(cvc5.InputLanguage.SMT_LIB_2_6, sys.argv[1])
symbols = parser.getSymbolManager()
while True:
    cmd = parser.nextCommand()
    if cmd.isNull():
        break
    out = cmd.invoke(solver, symbols)
    if out and out != "success\n":
        print(out, end="")
