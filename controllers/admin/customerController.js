const STATUS_CODES = require('../../constants/statusCodes');
const User=require("../../models/userSchema")



const customerInfo = async (req, res) => {
  try {
      let search = "";
      if (req.query.search) {
          search = req.query.search;
      }
      let page = 1;
      if (req.query.page) {
          page = parseInt(req.query.page);
      }
      const limit = 3;

      const userData = await User.find({
          isAdmin: false,
          $or: [
              { name: { $regex: ".*" + search + ".*", $options: "i" } },
              { email: { $regex: ".*" + search + ".*", $options: "i" } },
          ],
      })
      .sort({ createdOn: -1 }) // Sort by createdOn in descending order (latest first)
      .limit(limit)
      .skip((page - 1) * limit)
      .exec();

      const count = await User.countDocuments({
          isAdmin: false,
          $or: [
              { name: { $regex: ".*" + search + ".*", $options: "i" } },
              { email: { $regex: ".*" + search + ".*", $options: "i" } },
          ],
      });

      res.render('customers', {
          data: userData,
          totalPages: Math.ceil(count / limit),
          currentPage: page
      });
  } catch (error) {
      console.error(error);
      res.redirect("/pageerror");
  }
};


const customerBlocked = async (req, res) => {
    try {
      let id = req.params.id;
      await User.updateOne({ _id: id }, { $set: { isBlocked: true } });
      res.status(STATUS_CODES.OK).json({ message: "User blocked successfully" });
    } catch (error) {
      res.status(STATUS_CODES.INTERNAL_SERVER_ERROR).json({ message: "An error occurred", error });
    }
  };
  

const customerUnBlocked = async (req, res) => {
    try {
      let id = req.params.id;
      await User.updateOne({ _id: id }, { $set: { isBlocked: false } });
      res.status(STATUS_CODES.OK).json({ message: "User unblocked successfully" });
    } catch (error) {
      res.status(STATUS_CODES.INTERNAL_SERVER_ERROR).json({ message: "An error occurred", error });
    }
  };
  


module.exports={
    customerInfo,
    customerBlocked,
    customerUnBlocked,

}